require('dotenv').config();

const express = require('express');
const path = require('path');

const uploadRouter = require('./routes/upload');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

app.use('/', uploadRouter);

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Backend server listening on port ${PORT}`);
  console.log(`Storage root: ${path.join(__dirname, 'storage')}`);
});
