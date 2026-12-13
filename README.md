# AI-PrepInterviewer

## Local AI provider

For local development, Ollama can provide resume analysis without using the Gemini quota:

```env
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2:3b
```

Run Ollama on the development computer and start the API with `npm --prefix apps/api run dev`. Production Firebase Functions
must keep `AI_PROVIDER=gemini`, use `GEMINI_API_KEY`, and use `GEMINI_MODEL=gemini-3.6-flash`. The application rejects Ollama
configuration in production because a Firebase Function cannot reach the developer's localhost.