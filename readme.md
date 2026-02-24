## AideApps (buildless React + code-generating chatbot)

![Webpage preview](./image.png)

Live demo: https://karpatic.github.io/aideapps/

This repo is a **buildless React** playground powered by `bundless.sucrase.min.js`.

The app’s intended loop is:

1. You chat with the bot.
2. The bot returns a structured response with a `destination`:
	- `chat` for normal conversation/explanations
	- `iframe` for code changes
3. If `destination` is `iframe`, the app stores that project in memory (and localStorage) and **injects it into an iframe**.
4. The iframe uses Bundless at runtime to transpile JSX and resolve nested imports.
5. You can copy/paste the generated project JSON any time.

### How it works

- `index.html` loads:
	- React + ReactDOM from CDN (via importmap)
	- `bundless.sucrase.min.js` (runtime JSX + import rewriting)
	- `app.jsx` (your UI)

- `app.jsx` keeps a `project` object in state:

	```json
	{
		"entry": "/app.jsx",
		"files": {
			"/app.jsx": "...",
			"/components/Button.jsx": "..."
		}
	}
	```

	When `project` changes, the app rebuilds an iframe `srcdoc` that:
	- overrides `window.fetch` to serve `project.files` from an in-memory “virtual file system”
	- loads `bundless.sucrase.min.js`
	- includes a `<script type="text/babel" src="https://vfs.local/app.jsx">` pointing at the virtual entry

- `chatbot.jsx` sends the full conversation **plus the current project JSON** each turn, so the assistant can iteratively edit code.

### Run locally

You need to serve this folder over HTTP (opening `index.html` as a file URL can break module imports).

From the repo root (static only):

```bash
python3 -m http.server 5173
```

Then open:

`http://localhost:5173/`

#### OpenAI mode (client-side)

This app is fully client-side. Your API key is stored in browser `localStorage`, and requests are sent directly from the browser to the configured API endpoint.

### Configure the chatbot

Open the chat, then in **Settings → LLM** set:

- **API Key** (optional for some local servers)
- **Base URL**
	- OpenAI: `https://api.openai.com/v1`
	- Local OpenAI-compatible servers often look like: `http://localhost:1234/v1` or `http://localhost:11434/v1`
- **Model** (default: `gpt-5.2`)

This app calls the OpenAI-compatible endpoint:

`POST {baseUrl}/chat/completions`

### Required assistant output format

The assistant is now routed with a structured payload:

```json
{
	"destination": "chat",
	"chat_response": "Plain language answer shown in the chat UI.",
	"project": null
}
```

For code updates, `destination` must be `iframe` and include a full project:

```json
{
	"destination": "iframe",
	"chat_response": "Short summary for the user.",
	"project": {
		"entry": "/app.jsx",
		"files": {
			"/app.jsx": "import React from \"react\";\n...",
			"/components/Thing.jsx": "..."
		}
	}
}
```

Project notes:
- Imports should include extensions like `./components/Thing.jsx`.
- The entry file must render into `document.getElementById("react-root")`.

### Files

- `index.html`: importmap + loads bundless + app
- `bundless.sucrase.min.js`: runtime JSX transpiler + dynamic/nested import loader
- `app.jsx`: stores the generated project, injects into iframe, provides copy/export
- `chatbot.jsx`: chat UI + OpenAI-compatible client + response routing/project extraction
- `chatbot.css`: chat UI styles

### Security note

Putting API keys in the browser is risky because anyone with browser access can extract them.
