'use strict';

const {spawn} = require('node:child_process');
const readline = require('node:readline');

function startWorker(python, script, root) {
  const child = spawn(python, ['-u', script, root], {
    env: {...process.env, PYTHONIOENCODING: 'utf-8', OPENBLAS_NUM_THREADS: '4', OMP_NUM_THREADS: '4'},
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const pending = new Map();
  let counter = 0;
  let closed;

  function fail(error) {
    closed = error;
    for (const {reject} of pending.values()) reject(error);
    pending.clear();
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', code => fail(new Error('Python model worker stopped (' + code + ').')));
  readline.createInterface({input: child.stdout}).on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      fail(error);
      child.kill();
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    if (message.progress) {
      request.onProgress?.(message.progress);
      return;
    }
    pending.delete(message.id);
    if (message.error) request.reject(Object.assign(new Error(message.error), {status: message.status}));
    else request.resolve(message.result);
  });

  return {
    invoke(key, action, payload = {}, onProgress) {
      if (closed) return Promise.reject(closed);
      const id = ++counter;
      return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject, onProgress});
        child.stdin.write(JSON.stringify({id, key, action, ...payload}) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      child.kill();
      await exited;
    }
  };
}

module.exports = {startWorker};
