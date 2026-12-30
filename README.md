# YeetQuiz

A self-hosted live quiz game. The host puts the quiz on a big screen and players join on their phones by scanning a QR code or typing a 6-digit PIN. Faster correct answers score more points, and a leaderboard shows between questions.

- Create and edit quizzes in the browser (no accounts; every quiz is visible to everyone)
- Import and export quizzes as JSON, with image links per question
- Players join by QR code or PIN, and rejoin on their own after a reload or a dropped connection
- Write & vote and draw & vote questions: players type or draw an answer on their phones, then vote for their favourite
- Party games: a game type made up only of those prompts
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
| `mode` | `"party"` for a party game, where every question is `freetext` or `drawing`. Leave it out for a normal quiz |
| `questions[].question` | Required |
| `questions[].answers` | 2–6 answers. Each one can be a string or `{ "text": "...", "correct": true }` |
| `questions[].correct` | Index starting at 0, a list of indexes (any of them counts as correct), the answer text, or `true`/`false` for true/false questions |
| `questions[].type` | `"truefalse"` fills in the True/False answers for you. `"freetext"` and `"drawing"` have no `answers` or `correct`: players write or draw, then vote |
| `questions[].image`, `coverImage` | Optional `http(s)` image link |
| `questions[].timeLimit` | Seconds, from 5 to 240. Default 20 (60 for `freetext`, 90 for `drawing`) |
| `questions[].points` | `0` for no points, `1` for standard (default), `2` for double |

You can import several quizzes at once by uploading a JSON array of quizzes. [`examples/`](examples) holds three ready-made games: a general warm-up, a party game ([`party-game.json`](examples/party-game.json)) and a hard 10-question World of Warcraft lore quiz ([`wow-quiz.json`](examples/wow-quiz.json)) with an image on every question. They are added automatically the first time the app starts with an empty data folder. On an install that already has quizzes, import them from the JSON files, which can also be downloaded from `/example-quiz.json`, `/party-game.json` and `/wow-quiz.json` on your site.

## Scoring

A correct answer scores between 1000 points (answered instantly) and 500 points (answered at the buzzer). That amount is multiplied by the question's points setting. Each correct answer in a row after the first adds a streak bonus of +100, up to +500.

For `freetext` and `drawing` questions, the answer with the most votes scores 1000 points and the others score in proportion to it (half as many votes gives 500), multiplied by the points setting. Nobody can vote for their own answer, and names are hidden until the votes are in. If only one player answered, that answer wins without a vote. In big games each player votes among 12 of the answers, spread evenly. These questions do not affect streaks.

## How it works

- `server.js`: Express REST API (`/api/quizzes`), the QR code endpoint, static files and Socket.IO
- `lib/game.js`: the live game in memory (lobby, intro, question, vote, reveal, leaderboard, podium)
- `lib/creative.js`: checks written and drawn answers
- `lib/quiz.js`: checks and cleans up quiz JSON
- `lib/store.js`: one JSON file per quiz in `DATA_DIR/quizzes`
- `public/`: plain HTML, CSS and JS with no build step (`index`, `edit`, `host`, `play`)

Live games are kept in memory, so restarting the container ends any game in progress. Quizzes are not affected. If the host's browser disconnects, the game waits 15 minutes for the host to come back (just reload the host tab).
