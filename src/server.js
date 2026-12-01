const http = require('node:http');
const { createDatabase } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const db = createDatabase();
const handler = createApp(db);

const server = http.createServer(handler);

server.listen(PORT, HOST, () => {
  console.log(`Todo & Team Task server running at http://${HOST}:${PORT}`);
});
