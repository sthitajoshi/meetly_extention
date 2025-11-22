const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const FormData = require('form-data');
const fetch = require('node-fetch');
const ffmpeg = require('fluent-ffmpeg');
const { spawn } = require('child_process');

const router = express.Router();

const storageRoot = path.join(__dirname, '..', 'storage');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
const sessions = new Map();
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

ensureDirSync(storageRoot);

router.post('/upload-chunk', upload.single('chunk'), async (req, res) => {
  try {
    if (!OPENAI_API_KEY) {
      return res.status(500).json({ error: 'Missing OPENAI_API_KEY environment variable.' });
    }

    const { sessionId, order, startTimestamp, isLastChunk } = req.body;
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required.' });
    }

    const chunkOrder = Number(order);
    if (!Number.isFinite(chunkOrder)) {
      return res.status(400).json({ error: 'order must be a number.' });
    }

    const session = await getOrCreateSession(sessionId);
    let partialTranscript = null;

    if (req.file) {
      const chunkPath = await persistChunkFile(session, chunkOrder, req.file);
      session.chunks.push({ order: chunkOrder, path: chunkPath });
      partialTranscript = await transcribeWithWhisper(chunkPath, `chunk-${chunkOrder}`);
      session.transcripts.push({ order: chunkOrder, text: partialTranscript, startedAt: Number(startTimestamp) || Date.now() });
    }

    res.json({
      message: `Chunk ${chunkOrder} processed${req.file ? '' : ' (metadata only)'}.`,
      partialTranscript,
      isLastChunk: Boolean(isLastChunk === 'true' || isLastChunk === true),
    });
  } catch (error) {
    console.error('upload-chunk error', error);
    res.status(500).json({ error: error.message || 'Failed to process chunk.' });
  }
});

router.post('/upload-final', express.json(), async (req, res) => {
  try {
    if (!OPENAI_API_KEY) {
      return res.status(500).json({ error: 'Missing OPENAI_API_KEY environment variable.' });
    }

    const { sessionId } = req.body;
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required.' });
    }

    let session = sessions.get(sessionId);
    if (!session) {
      session = await loadSessionFromDisk(sessionId);
    }
    if (!session) {
      return res.status(404).json({ error: 'Session not found.' });
    }

    if (!session.chunks.length) {
      await cleanupSession(sessionId);
      return res.status(400).json({ error: 'No chunks uploaded for this session.' });
    }

    const stitchedPath = await stitchChunks(sessionId, session);
    const finalTranscript = await transcribeWithWhisper(stitchedPath, `session-${sessionId}`);

    const chunkTranscripts = session.transcripts
      .sort((a, b) => a.order - b.order)
      .map((entry) => entry.text)
      .join('\n');

    const combinedTranscript = finalTranscript || chunkTranscripts;
    const summary = combinedTranscript ? await summarizeTranscript(combinedTranscript) : null;

    await cleanupSession(sessionId);

    res.json({
      summary,
      transcript: combinedTranscript,
      chunkTranscripts,
    });
  } catch (error) {
    console.error('upload-final error', error);
    res.status(500).json({ error: error.message || 'Failed to finalize session.' });
  }
});

async function getOrCreateSession(sessionId) {
  let session = sessions.get(sessionId);
  if (session) return session;

  const sessionDir = path.join(storageRoot, sessionId);
  await fsp.mkdir(sessionDir, { recursive: true });
  session = { id: sessionId, dir: sessionDir, chunks: [], transcripts: [] };
  sessions.set(sessionId, session);
  return session;
}

async function persistChunkFile(session, order, file) {
  const filename = `chunk-${String(order).padStart(5, '0')}.webm`;
  const chunkPath = path.join(session.dir, filename);
  await fsp.writeFile(chunkPath, file.buffer);
  return chunkPath;
}

async function transcribeWithWhisper(filePath, purposeLabel) {
  const whisperBin = process.env.WHISPER_CPP_BIN || path.resolve(process.cwd(), 'whisper', 'main');
  const modelPath = process.env.WHISPER_CPP_MODEL;

  if (!modelPath) {
    throw new Error('WHISPER_CPP_MODEL env var is required when using whisper.cpp.');
  }

  if (!fs.existsSync(whisperBin)) {
    throw new Error(`whisper.cpp binary not found at ${whisperBin}`);
  }

  if (!fs.existsSync(modelPath)) {
    throw new Error(`Whisper model not found at ${modelPath}`);
  }

  const wavPath = await ensureWavInput(filePath);
  const outputBase = path.join(path.dirname(wavPath), `${path.basename(wavPath, path.extname(wavPath))}-${Date.now()}`);
  const transcriptPath = `${outputBase}.txt`;

  const args = ['-m', modelPath, '-f', wavPath, '-otxt', '-of', outputBase];
  if (process.env.WHISPER_CPP_THREADS) {
    args.push('-t', process.env.WHISPER_CPP_THREADS);
  }

  await runWhisperCpp(whisperBin, args, purposeLabel);

  const transcriptText = (await fsp.readFile(transcriptPath, 'utf8')).trim();

  await safeUnlink(transcriptPath);
  if (wavPath !== filePath) {
    await safeUnlink(wavPath);
  }

  return transcriptText;
}

async function summarizeTranscript(transcript) {
  if (!transcript) return null;

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.SUMMARY_MODEL || 'gpt-4o-mini',
      temperature: 0.4,
      messages: [
        { role: 'system', content: 'Summarize the meeting transcript focusing on decisions, action items, and blockers.' },
        { role: 'user', content: transcript.slice(0, 20_000) },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.warn('Summary request failed', errText);
    return null;
  }

  const data = await response.json();
  return data?.choices?.[0]?.message?.content?.trim() || null;
}

async function stitchChunks(sessionId, session) {
  const orderedChunks = session.chunks.sort((a, b) => a.order - b.order);
  const listFile = path.join(session.dir, 'chunks.txt');
  const lines = orderedChunks.map((chunk) => `file '${chunk.path.replace(/\\/g, '/')}'`).join('\n');
  await fsp.writeFile(listFile, lines, 'utf8');

  const outputPath = path.join(session.dir, `${sessionId}-stitched.webm`);

  await new Promise((resolve, reject) => {
    ffmpeg()
      .input(listFile)
      .inputOptions(['-f concat', '-safe 0'])
      .outputOptions(['-c copy'])
      .output(outputPath)
      .on('error', reject)
      .on('end', resolve)
      .run();
  });

  return outputPath;
}

async function cleanupSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  try {
    await fsp.rm(session.dir, { recursive: true, force: true });
  } catch (error) {
    console.warn('Failed to remove session directory', session.dir, error);
  }
  sessions.delete(sessionId);
}

function ensureDirSync(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

async function loadSessionFromDisk(sessionId) {
  const sessionDir = path.join(storageRoot, sessionId);
  let stats;
  try {
    stats = await fsp.stat(sessionDir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  if (!stats.isDirectory()) {
    return null;
  }

  const entries = await fsp.readdir(sessionDir);
  const chunks = entries
    .filter((name) => /^chunk-\d+\.webm$/i.test(name))
    .map((filename) => ({
      order: Number(filename.match(/(\d+)/)[0]),
      path: path.join(sessionDir, filename),
    }))
    .sort((a, b) => a.order - b.order);

  if (!chunks.length) {
    return null;
  }

  const session = { id: sessionId, dir: sessionDir, chunks, transcripts: [] };
  sessions.set(sessionId, session);
  return session;
}

async function ensureWavInput(inputPath) {
  if (path.extname(inputPath).toLowerCase() === '.wav') {
    return inputPath;
  }

  const wavPath = `${inputPath}.wav`;
  await new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions(['-ar 16000', '-ac 1', '-f wav'])
      .save(wavPath)
      .on('end', resolve)
      .on('error', reject);
  });

  return wavPath;
}

async function runWhisperCpp(binaryPath, args, purposeLabel) {
  await new Promise((resolve, reject) => {
    const proc = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderrData = '';
    proc.stderr.on('data', (chunk) => {
      stderrData += chunk.toString();
    });

    proc.on('error', (error) => {
      reject(new Error(`Failed to start whisper.cpp (${purposeLabel}): ${error.message}`));
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`whisper.cpp exited with code ${code} (${purposeLabel}): ${stderrData}`));
      }
    });
  });
}

async function safeUnlink(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('Failed to remove file', filePath, error.message);
    }
  }
}

module.exports = router;
