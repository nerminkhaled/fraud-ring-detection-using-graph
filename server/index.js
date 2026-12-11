'use strict';

const express = require('express');
const mongoose = require('mongoose');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const {gunzipSync} = require('node:zlib');
const {startWorker} = require('./worker');

const root = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || 8766);
const host = process.env.HOST || '127.0.0.1';
const MAX = 1024 ** 3;
const CHUNK = 8 * 1024 ** 2;
const KINDS = new Set(['transactions', 'classes', 'edges']);
const instance = randomUUID();
const transfers = new Map();
const running = new Map();
const locked = new Set();
const schema = new mongoose.Schema({
  _id: String, instance: {type:String, required:true}, files: {type:mongoose.Schema.Types.Mixed, default:{}},
  report: mongoose.Schema.Types.Mixed, validation: mongoose.Schema.Types.Mixed,
  job: {type:mongoose.Schema.Types.Mixed, default: {status:'idle'}},
  expireAt: {type:Date, expires:0}
}, {timestamps:true, minimize:false, versionKey:false});
const Session = mongoose.model('AnalysisSession', schema);
const app = express();
const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req,res)).catch(next);
const json = express.json({limit:'16kb'});
const binary = express.raw({type: () => true, limit:CHUNK + 65536});
let storage;
let worker;

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function assert(condition, status, message) {
  if (!condition) throw new RequestError(status, message);
}

const activeJob = id => running.get(id);
const folderFor = id => path.join(storage,id);
const transferKey = (id,kind) => id + ':' + kind;
const filePath = (id,kind,suffix) => path.join(folderFor(id),kind + suffix);

async function reset(session) {
  await worker.invoke(session.id, 'reset');
  session.validation = undefined;
  session.report = undefined;
  session.job = {status:'idle'};
}

function exclusive(req, action) {
  const {id} = req.dataset;
  assert(!activeJob(id) && !locked.has(id),409,'Wait for the active operation to finish.');
  locked.add(id);
  return Promise.resolve().then(action).finally(() => locked.delete(id));
}

app.disable('x-powered-by');
app.get('/api/health', (req,res) => res.json({status:'ok',node:process.versions.node,
  database:mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'}));

app.post('/api/sessions',wrap(async (req,res) => {
  const id = randomUUID();
  await Session.create({_id:id,instance,expireAt:new Date(Date.now() + 86400000)});
  await fs.mkdir(folderFor(id));
  res.json({id,max_file:MAX,chunk:CHUNK});
}));

app.use('/api/:sid',wrapSession);
function wrapSession(req,res,next) {
  Session.findOne({_id:req.params.sid,instance}).then(dataset => {
    if (!dataset) { next(new RequestError(404,'The local session expired. Refresh the page.')); return; }
    req.dataset = dataset;
    next();
  }).catch(next);
}

app.param('kind', (req,res,next,kind) => {
  next(KINDS.has(kind) ? undefined : new RequestError(404,'Unknown CSV role.'));
});

app.post('/api/:sid/files/:kind',json,wrap(async (req,res) => exclusive(req,async () => {
  const {name,size} = req.body;
  assert(typeof name === 'string' && name.length <= 255 && /\.csv$/i.test(name),400,'Choose a CSV file.');
  assert(Number.isSafeInteger(size) && size > 0 && size <= MAX,413,'CSV files must be nonempty and at most 1 GiB each.');
  const {id} = req.dataset;
  const {kind} = req.params;
  const pending = filePath(id,kind,'.pending.gz');
  await fs.writeFile(pending, '');
  transfers.set(transferKey(id,kind),{name,size,offset:0,pending});
  res.json({offset:0});
})));

app.put('/api/:sid/files/:kind',binary,wrap(async (req,res) => exclusive(req,async () => {
  const key = transferKey(req.dataset.id,req.params.kind);
  const current = transfers.get(key);
  assert(current && current.offset === Number(req.query.offset),409,'Select the file again to restart this upload.');
  let size;
  try {
    size = gunzipSync(req.body,{maxOutputLength:CHUNK}).length;
  } catch {
    throw new RequestError(422,'Invalid compressed CSV chunk.');
  }
  assert(size > 0 && size + current.offset <= current.size,422,'CSV chunk size does not match the upload.');
  try {
    await fs.appendFile(current.pending,req.body);
  } catch (error) {
    transfers.delete(key);
    await fs.rm(current.pending,{force:true}).catch(() => {});
    throw error;
  }
  current.offset += size;
  res.json({offset:current.offset});
})));

app.post('/api/:sid/files/:kind/finish',wrap(async (req,res) => exclusive(req,async () => {
  const session = req.dataset;
  const {kind} = req.params;
  const key = transferKey(session.id,kind);
  const current = transfers.get(key);
  assert(current && current.offset === current.size,409,'Upload is incomplete.');
  let preview;
  try {
    preview = await worker.invoke(session.id,'preview',{kind});
  } catch (error) {
    transfers.delete(key);
    await fs.rm(current.pending,{force:true});
    throw error;
  }
  await fs.rename(current.pending,filePath(session.id,kind,'.csv.gz'));
  transfers.delete(key);
  const file = {name:current.name,size:current.size,...preview};
  session.set('files',{...session.files,[kind]:file});
  await reset(session);
  await session.save();
  res.json(file);
})));

app.delete('/api/:sid/files/:kind',wrap(async (req,res) => exclusive(req,async () => {
  const session = req.dataset;
  const {kind} = req.params;
  await Promise.all(['.pending.gz','.csv.gz'].map(suffix=>fs.rm(filePath(session.id,kind,suffix),{force:true})));
  transfers.delete(transferKey(session.id,kind));
  const files = {...session.files};
  delete files[kind];
  session.set('files',files);
  await reset(session);
  await session.save();
  res.json({removed:kind});
})));

app.post('/api/:sid/jobs/:job',wrap(async (req,res) => exclusive(req,async () => {
  const session = req.dataset;
  const job = req.params.job;
  assert(job === 'validate' || job === 'analyze',404,'Unknown job.');
  assert([...KINDS].every(kind => session.files[kind]),409,'Upload all three Elliptic CSV files first.');
  assert(job === 'validate' || session.validation?.summary,409,'Validate the CSV files first.');
  if (job === 'validate') {
    session.validation = undefined;
    session.report = undefined;
  }
  session.job = {status:'running',message:'Starting job'};
  await session.save();
  running.set(session.id,session.job);
  res.status(202).json(session.job);

  worker.invoke(session.id,job,{files:session.files},message => {
    running.set(session.id,{status:'running',message});
  }).then(async output => {
    session.job = {status:'complete',...output};
    if (job === 'validate') session.validation = output;
    else session.report = output.analysis;
    await session.save();
  }).catch(async error => {
    session.job = {status:'error',message:error.message};
    await session.save();
  }).catch(error => console.error('Could not persist the job result',error)).finally(() => {
    running.delete(session.id);
  });
})));

app.get('/api/:sid/job', (req,res) => res.json(activeJob(req.dataset.id) || req.dataset.job));

function filtersFor(query,action) {
  const read = (name, size=120) => String(query[name] ?? '').slice(0,size);
  const number = (name, fallback=0) => {
    const value = Number(query[name]);
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  };
  const shared = {model:read('model'),variant:read('variant')};
  if (action === 'network') return {...shared,node:read('node'),step:number('step')};
  if (action === 'members') return {...shared,node:read('node'),page:number('page',1)};
  return {...shared,search:read('search'),step:number('step'),prediction:read('prediction'),
    risk:read('risk'),community:read('community'),sort:read('sort'),page:number('page',1),export:query.export === 'true'};
}

for (const action of ['results','network','members']) {
  app.get('/api/:sid/' + action,wrap(async (req,res) => {
    const session = req.dataset;
    assert(session.report,409,'Run analysis first.');
    assert(!locked.has(session.id) && !activeJob(session.id),409,'Wait for the active operation to finish.');
    const output = await worker.invoke(session.id,action,{filters:filtersFor(req.query,action)});
    if (output.csv) {
      res.download(path.join(folderFor(session.id),output.csv),'fraudguard-results.csv');
      return;
    }
    res.json(output);
  }));
}

app.use('/api', (req,res) => res.status(404).json({detail:'API route not found.'}));
app.use(express.static(path.join(root,'frontend')));
app.use((error,req,res,next) => {
  if (res.headersSent) return next(error);
  if (error.code === 'ENOSPC') {
    return res.status(507).json({detail:'The upload drive is full. Free disk space and select the file again.'});
  }
  const status = error.status || 500;
  if (status >= 500) console.error(error);
  res.status(status).json({detail:status === 500 ? 'Server error. Check the console.' : error.message});
});

async function start() {
  storage = await fs.mkdtemp(path.join(process.env.UPLOAD_ROOT || os.tmpdir(),'fraudguard-node-'));
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/fraudguard_local',
    {serverSelectionTimeoutMS:10000});
  worker = startWorker(process.env.FRAUDGUARD_PYTHON || 'python',path.join(root,'ml','worker.py'),storage);
  const server = app.listen(port,host,() => console.log('FraudGuard running at http://' + host + ':' + port));
  server.on('error', error => {
    console.error(error);
    process.exitCode = 1;
    server.close();
  });
  server.on('close',async () => {
    await worker.close();
    await mongoose.disconnect();
    await fs.rm(storage,{recursive:true,force:true}).catch(console.error);
  });
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => server.close());
}

start().catch(error => {
  console.error('FraudGuard could not start:',error.message);
  if (storage) fs.rm(storage,{recursive:true,force:true}).catch(console.error);
  process.exitCode = 1;
});

