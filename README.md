# YeetQuiz

A self-hosted live quiz game. The host puts the quiz on a big screen and players join on their phones by scanning a QR code or typing a 6-digit PIN. Faster correct answers score more points, and a leaderboard shows between questions.

- Host and play without an account. Sign in to create, edit and keep your own quizzes in the browser
- Search the front page, sort and filter it by quiz type, or let **Play random** pick a quiz for you
- Quiz store: publish your quizzes, and play, upvote or copy other people's
- Admin panel: site-wide games on the front page, users, and moderation of the store
- Import and export quizzes as JSON, with image links per question
- Players join by QR code or PIN. After a reload, a closed tab or a dropped connection they get the same seat, score and screen back, also in the lobby. Answers tapped while offline are sent on return.
- Write & vote questions: players write, draw, fill in a blank, decode an acronym, list three things or answer in emojis, then vote for their favourite
- Four party games: one-on-one duels, bluffing, drawing with fake titles, and "most likely to"
- Each question goes: intro, answers revealed one by one, timed answering, answer chart, leaderboard. The game ends on a podium with the full scoreboard, on the big screen and on every phone.
- Players see whether they were right, their points, their streak, their rank and the gap to the player ahead
- A male voice reads each question aloud on the host screen, in Swedish or English, with a mute button in the top right corner
- Built for phones first

## Deploy on Coolify

1. Push this repo to GitHub and create a new **Docker Compose** resource in Coolify that points to it.
2. Coolify reads `docker-compose.yml`. The `SERVICE_FQDN_YEETQUIZ_3000` variable tells it to make a domain and route it to port 3000. You can also set your own domain on the `yeetquiz` service.
3. Under **Environment Variables**, set these before you deploy:

   | Variable | Value |
   |---|---|
   | `PUBLIC_URL` | The https address of the site, such as `https://quiz.example.com`. Used for https-only sign-in cookies, the join QR code and links in emails |
   | `ADMIN_EMAIL` | The email address you will sign in with |
   | `ADMIN_PASSWORD` | A password of at least 10 characters |

4. Deploy, open the site and sign in. The **Admin** link is in the top bar. Change your password on your account page, and then remove `ADMIN_PASSWORD` from Coolify: it is only used while the site has no admin.

Everything is saved in the `quiz-data` volume, mounted at `/data`, so it survives redeploys.

### Email (optional)

With an SMTP server, new accounts confirm their email address and people can reset a forgotten password themselves. Set `SMTP_HOST`, `SMTP_PORT` (587 by default, or 465), `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM` (such as `quiz@example.com`). `PUBLIC_URL` must be set too. Without email, an admin can give someone a new password in the admin panel.

Accounts that were made before you turned email on have to confirm their address the next time they sign in.

### Other settings

| Variable | Default | |
|---|---|---|
| `AUTH_SECRET` | made on the first start and kept in the volume | Signs the sign-in cookies. At least 32 random characters. Changing it signs everyone out |
| `TRUST_PROXY` | `1` | How many reverse proxies are in front of the app. Coolify's own is 1. Use `0` when browsers reach the container directly, or people can dodge the rate limits |

### Backups

Everything is in one SQLite file. This writes a safe copy to `/data/backups` while the site runs, and keeps the newest 14:

```bash
node scripts/backup.js
```

In Coolify, add it as a **Scheduled Task** on the `yeetquiz` container. The copies are in the same volume, so also copy them to another machine now and then. To restore, stop the app, replace `/data/yeetquiz.db` with a copy and delete `yeetquiz.db-wal` and `yeetquiz.db-shm`.

### Locked out?

Run this in the container's terminal. It prints a new password and makes the account an admin:

```bash
node scripts/make-admin.js you@example.com
```

### Upgrading from a version without accounts

Nothing to do. On the first start, saved quizzes become site-wide games that everyone can still play and only admins can change. Their JSON files stay in `/data/quizzes` as a backup and are not used any more. Without `ADMIN_EMAIL` and `ADMIN_PASSWORD` the site works, but has no admin.

WebSockets (Socket.IO) work through Coolify's Traefik proxy without any extra setup.

### Run elsewhere

```bash
docker compose up -d --build
```

Uncomment the `ports:` section in `docker-compose.yml` to reach it at http://localhost:3000, and set `TRUST_PROXY=0` if there is no reverse proxy. The settings above can go in a `.env` file next to it.

### Run without Docker

Needs Node.js 22.13 or newer.

```bash
npm install && npm run fetch-voice && npm start
```

`npm run fetch-voice` downloads the voice model (about 130 MB). Without it the game works the same, just silently.

## Reading questions aloud

The host screen reads each question aloud, then reveals the answers. In party games it reads the rules, and each prompt when it first appears on the big screen. The rules are always in English. Players' phones stay silent. The 🔊 button in the top right corner of the host screen mutes the voice, and the browser remembers the choice.

The voice is [Supertonic 3](https://github.com/supertone-inc/supertonic), an open model that runs on the server's CPU through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). Nothing is sent to a speech service. The app works out from the quiz text whether it is in Swedish or English. The Docker image includes the model, and it needs about 400 MB of extra memory while running.

| Variable | Notes |
|---|---|
| `VOICE` | `M1` to `M5` are male (default `M1`), `F1` to `F5` are female. `off` turns the feature off and saves the memory |
| `VOICE_MODEL_DIR` | Folder with the voice model. Default `voice-model` in the project |

The model's weights are under the OpenRAIL-M license, which allows commercial use but rules out some uses, such as impersonating people.

## Quiz JSON format

```json
{
  "title": "My quiz",
  "description": "Optional",
  "coverImage": "https://example.com/cover.jpg",
  "questions": [
    {
      "question": "Capital of France?",
      "image": "https://example.com/paris.jpg",
      "timeLimit": 20,
      "points": 1,
      "answers": ["Rome", "Paris", "Oslo", "Bern"],
      "correct": 1
    },
    { "question": "The sky is blue.", "type": "truefalse", "correct": true },
    {
      "question": "Which are planets?",
      "answers": ["Mars", "Pluto", "Neptune", "The Sun"],
      "correct": [0, 2]
    },
    { "question": "The worst thing to say at a wedding", "type": "freetext" },
    { "question": "Draw a cat with a secret", "type": "drawing" }
  ]
}
```

| Field | Notes |
|---|---|
| `title` | Required |
| `mode`, `game`, `rounds` | Only for party games, see below |
| `questions[].question` | Required |
| `questions[].answers` | 2–6 answers. Each one can be a string or `{ "text": "...", "correct": true }` |
| `questions[].correct` | Index starting at 0, a list of indexes (any of them counts as correct), the answer text, or `true`/`false` for true/false questions |
| `questions[].type` | `"truefalse"` fills in the True/False answers for you. `"freetext"`, `"fillblank"` (put `___` in the question), `"acronym"` (the question is the letters), `"triple"`, `"emoji"` and `"drawing"` have no `answers` or `correct`: everyone answers, then votes |
| `questions[].image`, `coverImage` | Optional `http(s)` image link |
| `questions[].timeLimit` | Seconds, from 5 to 240. Default 20, or 45 to 90 for the write & vote types |
| `questions[].points` | `0` for no points, `1` for standard (default), `2` for double |

You can import several quizzes at once by uploading a JSON array of quizzes. [`examples/`](examples) holds ready-made games: a general warm-up, one of each party game (`party-*.json`) and a hard 10-question World of Warcraft lore quiz ([`wow-quiz.json`](examples/wow-quiz.json)) with an image on every question. They are added automatically the first time the app starts with an empty data folder. On an install that already has quizzes, sign in and import them from the JSON files, which can also be downloaded from `/example-quiz.json`, `/wow-quiz.json`, `/party-game.json`, `/party-bluff.json`, `/party-sketchy.json` and `/party-likely.json` on your site.

## Party games

Set `"mode": "party"` and pick a `game`:

| `game` | Players | Questions | How it works and scores |
|---|---|---|---|
| `duel` (default) | 3+ | Any of the write & vote types | Each prompt goes to two players and the others vote. Your share of the votes × 1000, plus 500 for a knockout (every vote, at least two). The last round counts double. |
| `bluff` | 2+ | `question`, `answer` (the truth) and optional `decoys` (extra lies for small groups) | Everyone writes a lie, then looks for the truth. 1000 for finding it, 500 for each player you fool. |
| `sketch` | 3+ | `question` is a title to draw | Up to 8 players a round draw a secret title. The others make up titles and look for the real one. Same points as `bluff`, and the artist gets 500 for each player who finds it. |
| `likely` | 3+ | `question`, such as "Who would…?" | Everyone picks a player. 500 for agreeing with the group, 500 for being its choice (at least two votes). |

`duel` and `sketch` have `rounds` (1 to 5, default 2 and 1) and deal prompts at random, reusing them only when they run out. In duels, groups of up to 8 get two prompts each per round. Bigger groups play up to 12 duels per round, and whoever sits out votes. All points are multiplied by the question's `points`.

## Scoring

A correct answer scores between 1000 points (answered instantly) and 500 points (answered at the buzzer). That amount is multiplied by the question's points setting. Each correct answer in a row after the first adds a streak bonus of +100, up to +500.

For write & vote questions in a quiz, the answer with the most votes scores 1000 points and the others score in proportion to it (half as many votes gives 500), multiplied by the points setting. Nobody can vote for their own answer, and names are hidden until the votes are in. If only one player answered, that answer wins without a vote. In big games each player votes among 12 of the answers, spread evenly. These questions do not affect streaks.

## How it works

- `server.js`: Express, the QR code endpoint, static files and Socket.IO
- `lib/routes.js`: the REST API for accounts, quizzes, the store and the admin panel
- `lib/auth.js`: accounts, sessions and roles, with [Better Auth](https://better-auth.com) (open source, runs inside the app)
- `lib/library.js`: saved quizzes, and who may see and change what
- `lib/db.js`: the SQLite database (`DATA_DIR/yeetquiz.db`) and its migrations
- `lib/security.js`: security headers, cross-site request checks and rate limits
- `lib/game.js`: the live game in memory (lobby, intro, dealing the answers, question, vote, reveal, leaderboard, podium)
- `lib/party.js`: the party games, each written as a script of steps
- `lib/creative.js`: checks written and drawn answers
- `lib/speech.js`: makes the audio for each question
- `lib/quiz.js`: checks and cleans up quiz JSON
- `public/`: plain HTML, CSS and JS with no build step (`index`, `edit`, `host`, `play`, `store`, `login`, `account`, `admin`)

## Accounts and security

- Quizzes are private until their owner publishes them. Admins see quizzes that are or were in the store, not private ones.
- Passwords are at least 10 characters and stored as scrypt hashes. Sessions are kept on the server, so signing out, a ban or a new password works right away.
- Session cookies are `HttpOnly`, `SameSite=Lax` and, with an https `PUBLIC_URL`, `Secure`. Changes from other websites are refused.
- A strict Content Security Policy only lets the site's own scripts run. Pictures in quizzes load straight from the sites they link to.
- Sign-in, sign-up, saving, voting, reporting and hosting are rate limited.
- The container runs as a normal user with a read-only file system and no extra privileges.

Live games are kept in memory, so restarting the container ends any game in progress. Quizzes are not affected. If the host's browser disconnects, the game waits 15 minutes for the host to come back and players see a notice that the host is away. To come back, reload the host tab, or if it was closed, press Host on the same quiz or "Return to game" on the front page in the same browser.
