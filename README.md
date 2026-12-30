# YeetQuiz

A self-hosted live quiz game. The host puts the quiz on a big screen and players join on their phones by scanning a QR code or typing a 6-digit PIN. Faster correct answers score more points, and a leaderboard shows between questions.

- Create and edit quizzes in the browser (no accounts; every quiz is visible to everyone)
- Import and export quizzes as JSON, with image links per question
- Players join by QR code or PIN, and rejoin on their own after a reload or a dropped connection
- Each question goes: intro, timed answers, answer chart, leaderboard. The game ends on a podium.
- Players see whether they were right, their points, their streak, their rank and the gap to the player ahead
- A male voice reads each question aloud on the host screen, in Swedish or English, with a mute button in the top right corner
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
npm install && npm run fetch-voice && npm start
```

`npm run fetch-voice` downloads the voice model (about 130 MB). Without it the game works the same, just silently.

## Reading questions aloud

The host screen reads each question aloud, and answers open once it has been read. Players' phones stay silent. The 🔊 button in the top right corner of the host screen mutes the voice, and the browser remembers the choice.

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
    }
  ]
}
```

| Field | Notes |
|---|---|
| `title` | Required |
| `questions[].question` | Required |
| `questions[].answers` | 2–6 answers. Each one can be a string or `{ "text": "...", "correct": true }` |
| `questions[].correct` | Index starting at 0, a list of indexes (any of them counts as correct), the answer text, or `true`/`false` for true/false questions |
| `questions[].type` | `"truefalse"` fills in the True/False answers for you |
| `questions[].image`, `coverImage` | Optional `http(s)` image link |
| `questions[].timeLimit` | Seconds, from 5 to 240. Default 20 |
| `questions[].points` | `0` for no points, `1` for standard (default), `2` for double |

You can import several quizzes at once by uploading a JSON array of quizzes. [`examples/`](examples) holds two ready-made quizzes: a general warm-up and a hard 10-question World of Warcraft lore quiz ([`wow-quiz.json`](examples/wow-quiz.json)) with an image on every question. Both are added automatically the first time the app starts with an empty data folder. On an install that already has quizzes, import them from the JSON files, which can also be downloaded from `/example-quiz.json` and `/wow-quiz.json` on your site.

## Scoring

A correct answer scores between 1000 points (answered instantly) and 500 points (answered at the buzzer). That amount is multiplied by the question's points setting. Each correct answer in a row after the first adds a streak bonus of +100, up to +500.

## How it works

- `server.js`: Express REST API (`/api/quizzes`), the QR code endpoint, static files and Socket.IO
- `lib/game.js`: the live game in memory (lobby, intro, question, reveal, leaderboard, podium)
- `lib/speech.js`: makes the audio for each question
- `lib/quiz.js`: checks and cleans up quiz JSON
- `lib/store.js`: one JSON file per quiz in `DATA_DIR/quizzes`
- `public/`: plain HTML, CSS and JS with no build step (`index`, `edit`, `host`, `play`)

Live games are kept in memory, so restarting the container ends any game in progress. Quizzes are not affected. If the host's browser disconnects, the game waits 15 minutes for the host to come back (just reload the host tab).
