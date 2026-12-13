# AI-PrepInterviewer

AI-powered interview preparation platform that helps candidates practice interviews using their resumes.

## Features
- User Registration and Login
- Resume Upload and AI Analysis
- Job Role Recommendations
- AI-Generated Interview Questions
- Technical, HR, Behavioral and Project Interviews
- Interview Scores and Feedback
- Interview History

## Tech Stack
- React.js, TypeScript
- Node.js, Express.js
- Turso Database, Drizzle ORM
- Google Gemini API
- Ollama
- Firebase

## Local AI Setup

For local development, use Ollama:

```env
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2:3b
```

For production, use Gemini:

```env
AI_PROVIDER=gemini
GEMINI_MODEL=gemini-3.6-flash
```

Keep API keys and passwords private. Never upload them to GitHub.

## Run Locally

Backend:

```bash
cd apps/api
npm run dev
```

Frontend:

```bash
cd apps/web
npm run dev
```

## Live Demo
https://ai-interview-now.web.app



## Author
Siddavatam Vishnavi
