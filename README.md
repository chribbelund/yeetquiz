# YeetQuiz

A self-hosted live quiz game. The host puts the quiz on a big screen and players join on their phones by scanning a QR code or typing a 6-digit PIN. Faster correct answers score more points, and a leaderboard shows between questions.

- Create and edit quizzes in the browser (no accounts; every quiz is visible to everyone)
- Import and export quizzes as JSON, with image links per question
- Players join by QR code or PIN. After a reload, a closed tab or a dropped connection they get the same seat, score and screen back, also in the lobby. Answers tapped while offline are sent on return.
- Write & vote questions: players write, draw, fill in a blank, decode an acronym, list three things or answer in emojis, then vote for their favourite
- Four party games: one-on-one duels, bluffing, drawing with fake titles, and "most likely to"
- Each question goes: intro, timed answers, answer chart, leaderboard. The game ends on a podium with the full scoreboard, on the big screen and on every phone.
- Players see whether they were right, their points, their streak, their rank and the gap to the player ahead
- Built for phones first

## Deploy on Coolify

1. Push this repo to GitHub and create a new **Docker Compose** resource in Coolify that points to it.
2. Coolify reads `docker-compose.yml`. The `SERVICE_FQDN_YEETQUIZ_3000` variable tells it to make a domain and route it to port 3000. You can also set your own domain on the `yeetquiz` service.
3. Deploy. Quizzes are stored as JSON files in the `quiz-data` volume, which is mounted at `/data`, so they survive redeploys.

Optional: set `PUBLIC_URL` (for example `https://quiz.example.com`) to choose the address in the join QR code. By default the QR code uses the address the host screen was opened on.

WebSockets (Socket.IO) work through Coolify's Traefik proxy without any extra setup.

### Run elsewhere

```bash
docker compose up -d --build
```

Uncomment the `ports:` section in `docker-compose.yml` to reach it at http://localhost:3000.

### Run without Docker

```bash
npm install && npm start
```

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

You can import several quizzes at once by uploading a JSON array of quizzes. [`examples/`](examples) holds ready-made games: a general warm-up, one of each party game (`party-*.json`) and a hard 10-question World of Warcraft lore quiz ([`wow-quiz.json`](examples/wow-quiz.json)) with an image on every question. They are added automatically the first time the app starts with an empty data folder. On an install that already has quizzes, import them from the JSON files, which can also be downloaded from `/example-quiz.json`, `/wow-quiz.json`, `/party-game.json`, `/party-bluff.json`, `/party-sketchy.json` and `/party-likely.json` on your site.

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

- `server.js`: Express REST API (`/api/quizzes`), the QR code endpoint, static files and Socket.IO
- `lib/game.js`: the live game in memory (lobby, intro, question, vote, reveal, leaderboard, podium)
- `lib/party.js`: the party games, each written as a script of steps
- `lib/creative.js`: checks written and drawn answers
- `lib/quiz.js`: checks and cleans up quiz JSON
- `lib/store.js`: one JSON file per quiz in `DATA_DIR/quizzes`
- `public/`: plain HTML, CSS and JS with no build step (`index`, `edit`, `host`, `play`)

Live games are kept in memory, so restarting the container ends any game in progress. Quizzes are not affected. If the host's browser disconnects, the game waits 15 minutes for the host to come back and players see a notice that the host is away. To come back, reload the host tab, or if it was closed, press Host on the same quiz or "Return to game" on the front page in the same browser.
