# instant_shit

Quick Online Pastebin cause moving things from one pc to another is a bitch

Now dockerized, prettified, and with SSL !

Go watch it in prod : [https://pad.hosh.it](https://pad.hosh.it)


# Development

- Run it: `npm ci --ignore-scripts`, then `node server.js` (DEV `config.json`, port 12121, state in `./data`).
- Test it: `npm test` (black-box server tests and the logging tests). `TESTING.md` has the container smoke,
  the compose smokes and the visual regression, and how to run everything in a container.
- Build and deploy: CI builds the image `ghcr.io/pazka/instantshit`. A release (Actions → release with
  `version=vX.Y.Z`) deploys it to pad.hosh.it through hosh-deploy. See `DEPLOY.md`.
