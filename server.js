const {log, requestLogger, errorRecorder, errField, configNamesSet} = require('./log.js')
const config = require('./config.js')('./config.json')
const express = require("express")
const app = express();
// Express's final handler prints every error (a bad JSON body, a 416...) on stderr unless env is "test";
// errorRecorder puts it in the JSON request line instead. Answers are unchanged: finalhandler only treats
// "production" differently, and the image never sets NODE_ENV.
if (app.get('env') !== 'production') app.set('env', 'test')
const path = require("path")
const server = require('http').createServer(app);
const fileUpload = require('express-fileupload');
const { rateLimit } = require('express-rate-limit');
const cors = require('cors');
const bodyParser = require('body-parser');
var fs = require('fs');

// maxHttpBufferSize caps a single socket message, so a huge payload
// can't blow up memory before the text-size check runs
var io = require('socket.io')(server, {maxHttpBufferSize: 1e6});

const MAX_FILE_SIZE = config("MAX_FILE_SIZE")
const MAX_TEXT_SIZE = config("MAX_TEXT_SIZE")
const maxFileSizeMo = Math.round(MAX_FILE_SIZE / (1024 * 1024))

let port = config('PORT', 80) || 80 // production config: env PORT (image default 80, hosh-deploy 8000)
let name = config('NAME', "Instant Shit")
let dataDirectory = process.env.DATA_DIR || 'data'
const currentFilePath = path.join(dataDirectory, 'currentFile')
const metaFilePath = path.join(dataDirectory, 'meta.json')
const textFilePath = path.join(dataDirectory, 'currentText.json')
const tmpDirectory = path.join(dataDirectory, 'tmp')

if (process.argv.includes('-p')) {
    port = process.argv[process.argv.findIndex(e => e === '-p') + 1]
}

if (process.argv.includes('-t')) {
    name = process.argv[process.argv.findIndex(e => e === '-t') + 1]
}

if (!fs.existsSync(dataDirectory)) {
    fs.mkdirSync(dataDirectory, {recursive: true});
}
if (!fs.existsSync(tmpDirectory)) {
    fs.mkdirSync(tmpDirectory, {recursive: true});
}
// clear aborted uploads left over from a previous run
for (const leftover of fs.readdirSync(tmpDirectory)) {
    try { fs.unlinkSync(path.join(tmpDirectory, leftover)) } catch (e) { /* ignore */ }
}

// Paths never reach the log: an fs error names DATA_DIR files, and the data dir's path is the operator's.
const hiddenPaths = [path.resolve(dataDirectory),
    ...[currentFilePath, metaFilePath, textFilePath, tmpDirectory].flatMap(p => [p, path.resolve(p)])]
const fsErr = err => errField(err, hiddenPaths)
// A saved file that is not valid JSON: V8's SyntaxError message (and the stack, which repeats it) quotes the
// start of the input, i.e. the paste or the file name. Only the type and the position are logged.
function restoreErr(err) {
    if (!(err instanceof SyntaxError)) return fsErr(err)
    const at = /\bat position (\d+)/.exec(err.message)
    const safe = new SyntaxError(at ? `invalid JSON at position ${at[1]}` : 'invalid JSON')
    safe.stack = String(err.stack || '').split('\n').filter(l => /^\s+at /.test(l)).join('\n')
    return fsErr(safe)
}

// ---- persisted state: survives container restarts ----------------------------
var currentQuillObj = "";
var currentFileMeta = {name: "", size: 0, mimetype: "", time: 0};
var lastTextUpdate = Date.now();

try {
    if (fs.existsSync(metaFilePath)) {
        currentFileMeta = JSON.parse(fs.readFileSync(metaFilePath))
    } else if (fs.existsSync(currentFilePath)) {
        // file uploaded by an older version of the app: name is lost but the file isn't
        const stat = fs.statSync(currentFilePath)
        currentFileMeta = {name: "restored-file", size: stat.size, mimetype: "application/octet-stream", time: stat.mtimeMs}
    }
} catch (err) {
    log.error('restore_failed', 'Could not restore file metadata', {what: 'file_meta', ...restoreErr(err)})
}

try {
    if (fs.existsSync(textFilePath)) {
        const saved = JSON.parse(fs.readFileSync(textFilePath))
        currentQuillObj = saved.content
        lastTextUpdate = saved.time
    }
} catch (err) {
    log.error('restore_failed', 'Could not restore notepad content', {what: 'text', ...restoreErr(err)})
}

// A save writes a temporary file next to the target, then renames it over the target: a stop at any moment
// leaves either the previous save or the new one, never an emptied file.
let saveSeq = 0
const partName = file => `${file}.${process.pid}-${saveSeq++}.part`
const writing = {text: 0, file_meta: 0} // async saves in progress, finished on shutdown
function saveAtomic(what, file, data) {
    const part = partName(file)
    writing[what]++
    fs.writeFile(part, data, err => {
        const done = e => {
            writing[what]--
            if (e) {
                fs.unlink(part, () => {})
                log.error('persist_failed', what === 'text' ? 'Could not persist notepad content' : 'Could not persist file metadata',
                    {what, ...fsErr(e)})
            }
        }
        if (err) return done(err)
        fs.rename(part, file, done)
    })
}
function saveAtomicSync(what, file, data) {
    const part = partName(file)
    try {
        fs.writeFileSync(part, data)
        fs.renameSync(part, file)
    } catch (err) {
        try { fs.unlinkSync(part) } catch (e) { /* not created */ }
        log.error('persist_failed', what === 'text' ? 'Could not persist notepad content' : 'Could not persist file metadata',
            {what, ...fsErr(err)})
    }
}
// leftovers of a save cut short by a crash
for (const f of fs.readdirSync(dataDirectory)) {
    if (/^(meta|currentText)\.json\.\d+-\d+\.part$/.test(f)) try { fs.unlinkSync(path.join(dataDirectory, f)) } catch (e) { /* ignore */ }
}

const textJson = () => JSON.stringify({content: currentQuillObj, time: lastTextUpdate})

function persistMeta() {
    saveAtomic('file_meta', metaFilePath, JSON.stringify(currentFileMeta))
}

let textSaveTimer = null
function persistTextSoon() {
    if (textSaveTimer) return
    textSaveTimer = setTimeout(() => {
        textSaveTimer = null
        saveAtomic('text', textFilePath, textJson())
    }, 2000)
}

// on shutdown: write now what is waiting for its timer or still being written, synchronously
function persistNow() {
    const textDue = textSaveTimer !== null || writing.text > 0
    if (textSaveTimer) clearTimeout(textSaveTimer)
    textSaveTimer = null
    if (textDue) saveAtomicSync('text', textFilePath, textJson())
    if (writing.file_meta > 0) saveAtomicSync('file_meta', metaFilePath, JSON.stringify(currentFileMeta))
}

// ---- middlewares -------------------------------------------------------------
app.set('trust proxy', 1) // behind traefik: rate-limit on the real client IP
app.use(requestLogger(log, undefined, hiddenPaths)) // X-Request-Id + one JSON line for a 5xx or a slow answer (never the path or the IP)

// reject oversize uploads before reading the body at all
app.use('/newFile', (req, res, next) => {
    const announced = parseInt(req.headers['content-length'], 10)
    // small margin for the multipart envelope around the file itself
    if (!isNaN(announced) && announced > MAX_FILE_SIZE + 1024 * 1024) {
        return res.status(413).send({
            status: false,
            message: `File too big, max is ${maxFileSizeMo} Mo`
        });
    }
    next()
})

const uploadLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 15, // uploads per IP per 10 minutes
    standardHeaders: true,
    legacyHeaders: false,
    ipv6Subnet: false, // one bucket per IPv6 address, as before express-rate-limit 8 (which groups by /56)
    message: {status: false, message: "Too many uploads, try again in a few minutes"}
})
// rate-limit before the body is even read, so spam costs nothing
app.use('/newFile', uploadLimiter)

// uploads stream to disk (inside the data volume), never buffered in RAM
app.use(fileUpload({
    createParentPath: true,
    useTempFiles: true,
    tempFileDir: tmpDirectory,
    limits: {fileSize: MAX_FILE_SIZE},
    abortOnLimit: true,
    responseOnLimit: `File too big, max is ${maxFileSizeMo} Mo`
}));

const downloadLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30, // downloads per IP per minute
    standardHeaders: true,
    legacyHeaders: false,
    ipv6Subnet: false,
    message: {status: false, message: "Too many downloads, slow down"}
})

app.use(cors(config('CORS')));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({extended: true}));

app.use('/', express.static(path.join(__dirname, "www")));

// ---- notepad sync, throttled per client --------------------------------------
// token bucket: fast typing passes, a flood of programmatic updates doesn't
const TXT_BUCKET_CAPACITY = 40
const TXT_BUCKET_REFILL_PER_S = 15
let roomNeedsResync = false

io.sockets.on('connection', function (socket) {
    log.debug('socket_connect', 'client connected', {clients: io.engine.clientsCount});

    let tokens = TXT_BUCKET_CAPACITY
    let lastRefill = Date.now()

    socket.emit("my-id", socket.id);
    socket.join("global_room");

    socket.on('txt_update', function (data) {
        if (!data || typeof data !== 'object') return

        const now = Date.now()
        tokens = Math.min(TXT_BUCKET_CAPACITY, tokens + (now - lastRefill) / 1000 * TXT_BUCKET_REFILL_PER_S)
        lastRefill = now
        if (tokens < 1) {
            // dropped: everyone will need the full content on the next accepted update
            roomNeedsResync = true
            socket.emit('new_text', {from: socket.id, time: lastTextUpdate, error: "Slow down ! Too many edits at once."})
            return
        }
        tokens -= 1

        const content = data.content
        const contentSize = JSON.stringify(content || "").length
        if (contentSize > MAX_TEXT_SIZE) {
            socket.emit('new_text', {from: socket.id, time: lastTextUpdate, error: `Text is too big ! Maximum length is ${MAX_TEXT_SIZE}, yours is ${contentSize}`})
            return
        }
        currentQuillObj = content

        lastTextUpdate = now;
        persistTextSoon()
        const resync = roomNeedsResync
        roomNeedsResync = false
        io.to("global_room").emit('new_text', {from: socket.id, time: lastTextUpdate, val: data, resync})
    });

    socket.on('disconnect', reason => {
        log.debug('socket_disconnect', 'client disconnected', {reason, clients: io.engine.clientsCount});
    });
});

// ---- routes ------------------------------------------------------------------
// GET/HEAD /healthz (hosh.it box standard): proves the data dir is writable and the state readable.
// Never returns the paste or the file name.
let healthProbe = 0
app.get('/healthz', async (req, res) => {
    const probe = path.join(dataDirectory, `.healthz-${process.pid}-${healthProbe++}`)
    try {
        const token = String(Date.now())
        await fs.promises.writeFile(probe, token)
        const back = await fs.promises.readFile(probe, 'utf8')
        await fs.promises.unlink(probe)
        if (back !== token) throw new Error('read back mismatch')
        await fs.promises.access(tmpDirectory, fs.constants.W_OK)
        const hasFile = Boolean(currentFileMeta.name) && fs.existsSync(currentFilePath)
        res.set('Cache-Control', 'no-store').send({
            status: 'ok',
            dataWritable: true,
            file: hasFile ? {size: currentFileMeta.size, time: currentFileMeta.time} : null,
            text: {time: lastTextUpdate, saved: fs.existsSync(textFilePath)},
            clients: io.engine.clientsCount,
            uptime: Math.round(process.uptime())
        })
    } catch (err) {
        fs.promises.unlink(probe).catch(() => {})
        log.error('healthz_failed', 'healthz failed', {code: err.code || 'probe failed'})
        res.status(503).set('Cache-Control', 'no-store').send({status: 'error', dataWritable: false, error: err.code || 'probe failed'})
    }
})

app.get('/title', (req, res) => {
    res.send(name)
})

app.get('/limits', (req, res) => res.send({maxFileSize: MAX_FILE_SIZE, maxTextSize: MAX_TEXT_SIZE}))

app.get('/all', (req, res) => res.send(
    {
        txt: {
            time: lastTextUpdate,
            val: currentQuillObj
        },
        file: {
            time: currentFileMeta.time,
            val: currentFileMeta.name,
            size: currentFileMeta.size
        }
    })
)

app.get('/file', downloadLimiter, (req, res) => {
    if (!currentFileMeta.name || !fs.existsSync(currentFilePath)) {
        return res.status(404).send({status: false, message: "No file has been uploaded yet"})
    }
    // what res.download did in Express 4; Express 5's res.download 404s when DATA_DIR has a dot-directory
    // anywhere in its path and formats Content-Disposition differently (unquoted names, "?" fallback)
    res.sendFile(path.resolve(currentFilePath), {
        dotfiles: 'allow',
        headers: {'Content-Disposition': contentDisposition(currentFileMeta.name)}
    })
})

// Content-Disposition exactly as Express 4 sent it (content-disposition 0.5.4, MIT, jshttp), type "attachment"
function contentDisposition(filename) {
    const name = path.basename(filename)
    const isQuotedString = /^[\x20-\x7e\x80-\xff]+$/.test(name)
    const fallbackName = name.replace(/[^\x20-\x7e\xa0-\xff]/g, '?') // latin1 fallback
    const hasFallback = fallbackName !== name
    let header = 'attachment'
    if (isQuotedString || hasFallback) {
        header += '; filename="' + (hasFallback ? fallbackName : name).replace(/([\\"])/g, '\\$1') + '"'
    }
    if (hasFallback || !isQuotedString || /%[0-9A-Fa-f]{2}/.test(name)) {
        header += "; filename*=UTF-8''" + encodeURIComponent(name)
            .replace(/[\x00-\x20"'()*,/:;<=>?@[\\\]{}\x7f]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    }
    return header
}

app.post('/newFile', async (req, res) => {
    try {
        if (!req.files || !req.files.newFile) {
            return res.status(400).send({
                status: false,
                message: 'No file uploaded'
            });
        }

        let newFile = req.files.newFile;
        if (Array.isArray(newFile)) newFile = newFile[0]
        if (newFile.size > MAX_FILE_SIZE) {
            return res.status(413).send({
                status: false,
                message: `File too big, max is ${maxFileSizeMo} Mo, yours is ${Math.round(newFile.size / (1024 * 1024))} Mo`
            });
        }

        await newFile.mv(currentFilePath);

        currentFileMeta = {
            name: newFile.name || "unnamed-file",
            size: newFile.size,
            mimetype: newFile.mimetype,
            time: Date.now()
        }
        persistMeta()
        log.info('file_uploaded', 'new file', {size: currentFileMeta.size})
        io.to("global_room").emit('new_file', {time: currentFileMeta.time, val: currentFileMeta.name, size: currentFileMeta.size})

        res.send({
            status: true,
            message: 'File is uploaded',
            data: {
                name: currentFileMeta.name,
                mimetype: currentFileMeta.mimetype,
                size: currentFileMeta.size
            }
        });
    } catch (err) {
        // the error names DATA_DIR paths only (the upload's own name is never in an fs error): hidden
        log.error('upload_failed', 'Upload failed', fsErr(err))
        res.status(500).send({status: false, message: "Upload failed on the server, try again"});
    }
});

// Express default error answers stay as they were; the error goes to the request line
app.use(errorRecorder)

function writable(dir) {
    try { fs.accessSync(dir, fs.constants.W_OK); return true } catch (e) { return false }
}

server.listen(port, () => {
    log.info('startup', 'Listening on http://localhost:' + port, {
        port: Number(port),
        data_dir_writable: writable(dataDirectory) && writable(tmpDirectory),
        log_level: log.level,
        config: configNamesSet(),
    })
});

// docker stop sends SIGTERM to node (PID 1 in the image): finish the pending saves, one line, exit
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
        persistNow()
        log.info('shutdown', 'stopping', {signal, uptime_s: Math.round(process.uptime())})
        process.exit(0)
    })
}
