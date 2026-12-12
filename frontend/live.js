'use strict';

const live = {
  session: null, busy: false, analysis: null, result: null, network: null,
  members: null, memberPage: 1, anchor: '', viewVersion: 0
};
const metricsNames = [['precision', 'Precision'], ['recall', 'Recall'], ['f1', 'F1-Score'],
  ['ap', 'Average Precision'], ['accuracy', 'Accuracy']];
const percent = n => n == null ? '—' : (n * 100).toFixed(2) + '%';
const scoreText = n => n == null ? '—' : n.toFixed(4);
const thresholdText = n => n == null ? '—' : Number(n.toPrecision(10)).toString();
const nowRun = () => live.analysis?.runs.find(run => run.model === models[state.model] &&
  run.variant === state.variant) || live.analysis?.runs.find(run => run.model === models[state.model] &&
    run.variant === 'Baseline');

async function request(url, options) {
  const response = await fetch(url, options);
  const json = await response.json();
  if (!response.ok) throw new Error(typeof json.detail === 'string' ? json.detail : 'The request failed.');
  return json;
}
const optionsFor = (method, data) => ({
  method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)
});
async function session() {
  if (!live.session) live.session = await request('/api/sessions', {method:'POST'});
  return live.session;
}
const apiPath = path => '/api/' + live.session.id + '/' + path;
async function work(action) {
  if (live.busy) { toast('An upload or model job is in progress.'); return; }
  live.busy = true;
  document.body.dataset.busy = 'true';
  try {
    await action();
  } catch (error) {
    toast(error.message);
  } finally {
    live.busy = false;
    document.body.dataset.busy = 'false';
    render();
  }
}
function resetAnalysis() {
  state.summary = null;
  state.validation = null;
  state.analysis = false;
  Object.assign(live, {analysis:null, result:null, network:null, members:null, memberPage:1, anchor:''});
  ++live.viewVersion;
}
function uploadRole(header) {
  const fields = header.replace(/^\uFEFF/, '').split(',').map(field =>
    field.trim().replace(/^"|"$/g, '').toLowerCase());
  if (fields.includes('class')) return 'classes';
  if (['txid1', 'source_id'].includes(fields[0])) return 'edges';
  if (fields.length === 167) return 'transactions';
  throw new Error('Could not identify the CSV. Select an Elliptic features, edgelist or classes file.');
}
async function receive(list) {
  const files = Array.from(list);
  $('#files').value = '';
  if (!files.length) return;
  return work(async () => {
    state.demo = false;
    state.demoUpload = null;
    go('upload');
    const limits = await session();
    const errors = [];
    const updated = [];
    for (const file of files) {
      try {
        if (!/\.csv$/i.test(file.name)) throw new Error('Choose a CSV file.');
        if (!file.size || file.size > limits.max_file) throw new Error('Size must be between 1 byte and 1 GiB.');
        const first = (await file.slice(0, 256 * 1024).text()).split(/\r?\n/, 1)[0];
        const kind = uploadRole(first);
        const url = apiPath('files/' + kind);
        await request(url, optionsFor('POST', {name:file.name,size:file.size}));
        for (let offset = 0; offset < file.size; offset += limits.chunk) {
          const progress = Math.floor(offset * 100 / file.size);
          toast('Uploading ' + file.name + ' · ' + progress + '%');
          const compressed = file.slice(offset, offset + limits.chunk).stream()
            .pipeThrough(new CompressionStream('gzip'));
          const body = await new Response(compressed).blob();
          await request(url + '?offset=' + offset, {method:'PUT',body});
        }
        state.files[kind] = await request(url + '/finish', {method:'POST'});
        updated.push(file.name);
        resetAnalysis();
      } catch (error) {
        errors.push(file.name + ' — ' + error.message);
      }
    }
    toast(errors.join(' · ') || (updated.length === 1 ? 'File uploaded.' : 'Files uploaded.') + ' Run validation when all three files are ready.');
  });
}
async function validate() {
  if (state.demo) return;
  return work(async () => {
    resetAnalysis();
    const answer = await runJob('validate');
    state.validation = answer.errors;
    state.summary = answer.summary || null;
    toast(answer.summary ? 'All checks passed. Start analysis when ready.' : 'Validation found issues. Review the checks below.');
  });
}
async function runJob(job) {
  let answer = await request(apiPath('jobs/' + job), {method:'POST'});
  while (answer.status === 'running') {
    toast(answer.message + '…');
    await new Promise(resolve => setTimeout(resolve, 700));
    answer = await request(apiPath('job'));
  }
  if (answer.status !== 'complete') throw new Error(answer.message || 'The operation failed.');
  return answer;
}
async function startAnalysis() {
  return work(async () => {
    const answer = await runJob('analyze');
    live.analysis = answer.analysis;
    Object.assign(live, {result:null, network:null, members:null, memberPage:1, anchor:''});
    state.analysis = true;
    state.model = models.indexOf(live.analysis.best.model);
    state.variant = live.analysis.best.variant;
    state.filter.risk = '';
    state.resultPage = 1;
    go('results');
    toast('Analysis complete. All model variants are ready.');
    await refreshView();
  });
}
function query(extra={}) {
  const run = nowRun();
  return new URLSearchParams({model:run.model, variant:run.variant,...extra});
}
function resultURL(extra={}) {
  const f = state.filter;
  return apiPath('results?' + query({search:f.search,step:f.time || 0,prediction:f.prediction,
    risk:f.risk,community:f.community,sort:f.sort,page:state.resultPage,...extra}));
}
async function refreshView() {
  if (state.demo || !live.analysis) return;
  const version = ++live.viewVersion;
  try {
    if (state.page === 'results') {
      const result = await request(resultURL());
      if (version === live.viewVersion) live.result = result;
    }
    if (state.page === 'network' && !live.network) {
      const result = await request(apiPath('network?' + query({node:live.anchor,step:state.networkTime || 0})));
      if (version === live.viewVersion) {
        live.network = result;
        state.node = 0;
        live.anchor = result.nodes[0]?.id || '';
      }
    }
    if (state.page === 'members') {
      const node = live.network?.nodes[state.node]?.id || live.anchor;
      if (node) {
        const result = await request(apiPath('members?' + query({node,page:live.memberPage})));
        if (version === live.viewVersion) live.members = result;
      }
    }
    if (version === live.viewVersion) render();
  } catch (error) {
    if (version === live.viewVersion) toast(error.message);
  }
}

function metricRows(run) {
  return metricsNames.map(([key, name]) => [name, percent(run?.test[key])]);
}
function modelControls() {
  const variants = ['Baseline','Graph-Enhanced'];
  if (state.model === 1) variants.push('All provided features');
  return `<div class="live-run-controls">${field('Model','liveModel',models.map((name,i)=>[i,name]),state.model)}
    ${field('Feature set','liveVariant',variants,state.variant)}</div>`;
}
const knownPill = row => row.flag == null ? pill('Unscored','amber') : row.flag ?
  pill('Model flagged','red') : pill('Model not flagged');
const predictPill = row => pill(row.prediction,row.prediction === 'Illicit'?'red':'');
function paging(page, result, action) {
  const total = result?.total || 0;
  const max = Math.max(1, Math.ceil(total / 25));
  return `<div class="pager"><span>${total ? ((page - 1)*25+1)+'–'+Math.min(total,page*25)+' of '+num(total) : 'No matching transactions'}</span>
    <div class="row">${page > 1 ? btn('Previous',action,page-1,'secondary') : disabled('Previous')}
    ${pill(page+' / '+max)}${page < max ? btn('Next',action,page+1,'secondary') : disabled('Next')}</div></div>`;
}

const baseOverview = overview, baseResults = results, baseNetwork = network;
const baseMembers = members, basePerformance = performance, baseCompare = compare, baseGraphData = graphData;

// Reuse the original chart cards (class donut + transactions over time) from app.js,
// but fill the Risk card with the real model run instead of the "not run" placeholder.
function overviewCharts(summary, run) {
  const tpl = document.createElement('template');
  tpl.innerHTML = baseOverview();
  const cards = [...tpl.content.querySelectorAll('.overview-charts > .card')];
  if (cards.length < 3) return '';
  const flagged = run.flagged, scored = run.scored, rate = scored ? flagged / scored * 100 : 0;
  const risk = card(`<h3>Risk Overview</h3><p>${e(run.model)} · ${e(run.variant)}</p>
    <div class="risk-value">${rate.toFixed(1)}%</div><p>model-flagged transactions</p>
    <div class="meter"><i style="width:${rate}%"></i></div>
    <div class="between"><span><i class="dot red"></i>Model-flagged</span><b>${num(flagged)}</b></div>
    <div class="between"><span><i class="dot"></i>Non-flagged</span><b>${num(scored - flagged)}</b></div>
    <div class="chartfoot">Model flags ≠ ground-truth class labels.</div>`);
  return `<div class="grid overview-charts">${cards[0].outerHTML}${cards[1].outerHTML}${risk}</div>`;
}
overview = function () {
  if (state.demo || !live.analysis) return baseOverview();
  const summary = dataSummary(), run = nowRun(), best = live.analysis.best;
  return heading('Analysis overview', 'Explore the uploaded Elliptic dataset and model outcomes.',
    btn('Upload dataset','nav','upload')) +
    stats([['Total Transactions',num(summary.n),'Across '+summary.steps+' time steps'],
      ['Graph Edges',num(summary.edges),'Directed links'],['Illicit Labels',num(summary.illicit),'Ground-truth labels','var(--red)'],
      ['Unknown Labels',num(summary.unknown),'Included in graph construction','var(--gray)']]) +
    overviewCharts(summary, run) +
    card(`<div class="between"><div><h2>Latest analysis</h2><p>Primary run selected by validation F1, with Average Precision as the tie-breaker.</p></div>
      ${btn('View results','nav','results')}</div>
      ${table(['Model','Feature set','Test F1','Decision threshold'],[[e(best.model),e(best.variant),percent(best.test.f1),thresholdText(best.threshold)]])}`) +
    stats([['Scored Transactions',num(run.scored),'Time steps 35–49'],['Model Flags',num(run.flagged),e(run.model)],
      ['Licit Labels',num(summary.licit),'Ground-truth labels'],['Communities',num(live.analysis.communities),'Louvain groups']]);
};
results = function () {
  if (state.demo) return baseResults();
  if (!live.analysis) return heading('Bitcoin Transaction Results','Run analysis to generate model predictions.') +
    notice('Upload your dataset','Upload and validate the three Elliptic CSVs.') + btn('Upload Dataset','nav','upload');
  const run = nowRun(), f = state.filter;
  return heading('Bitcoin Transaction Results','Review model predictions and investigate flagged transactions.',
    btn('Export Results ↓','exportResults')) + modelControls() +
    stats([['Scored Transactions',num(run.scored),'Time steps 35–49'],['Predicted Illicit',num(run.flagged),
      'Score ≥ '+thresholdText(run.threshold),'var(--red)'],['Predicted Licit',num(run.scored-run.flagged),
      'Score below decision threshold'],['High-Risk Scores',num(run.high),'Score ≥ 0.90','var(--red)']]) +
    card(`<div class="cardhead"><h2>Transactions</h2><p>${e(run.model)} · ${e(run.variant)} · Model probability of the illicit class</p></div>
      <div class="filters">${field('Transaction ID','search',null,f.search,'Search transaction ID')}
       ${field('Time step','time',[['','All test steps'],...state.summary.times.filter(t=>t>34)],f.time)}
       ${field('Prediction','prediction',[['','All predictions'],'Illicit','Licit'],f.prediction)}
       ${field('Risk level','risk',[['','All levels'],'High','Medium','Low'],f.risk)}
       ${field('Community','community',null,f.community,'e.g. 35:2')}
       ${field('Sort','sort',[['desc','Score ↓'],['asc','Score ↑']],f.sort)}</div>
       ${table(['Transaction ID','Time Step','Prediction','Risk Score','Risk Level','Community','Actions'],
         (live.result?.items||[]).map(r=>[e(r.id),r.step,predictPill(r),scoreText(r.score),e(r.risk),e(r.community),
         btn('View details →','result-detail',r.id,'link')]),'results-table')}
       ${paging(state.resultPage,live.result,'result-page')}`,'flush') +
    '<small>Risk bands are independent of the model threshold. High ≥ 0.90 · Medium 0.75–&lt;0.90 · Low &lt;0.75.</small>';
};

graphData = function () {
  if (state.demo || !live.analysis || !live.network) return baseGraphData();
  const {nodes,edges} = live.network;
  return {nodes:nodes.map(n=>[n.id,500+n.x*380,335+n.y*260,
    Math.min(25,9+Math.sqrt(n.rank)*3),n.flag == null?'gray':n.flag?'red':'green']),edges};
};
network = function () {
  if (state.demo) return baseNetwork();
  if (!live.analysis) return heading('Fraud Network Explorer','Run analysis to inspect connected transactions and communities.') +
    btn('Upload Dataset','nav','upload');
  const sel = live.network?.nodes[state.node];
  const run = nowRun(), scope = live.network?.nodes || [];
  const graphMessage = scope.length+' transactions · '+(live.network?.edges.length||0)+' directed links';
  return heading('Fraud Network Explorer','Inspect the two-hop neighborhood of a transaction.',
    btn('Export Network ↓','exportNetwork')) + modelControls() +
    card(`<div class="live-run-controls">${field('Transaction ID','networkId',null,live.anchor,'Enter a transaction ID')}
      ${field('Time step','networkTime',[['','Any time step'],...state.summary.times],state.networkTime)}
      ${field('Node size','nodeSize',['PageRank','Uniform'],state.nodeSize)}
      ${field('Node color','nodeColor',['Model prediction','Uniform'],state.nodeColor)}
      ${btn('Apply filters','networkFilter')}</div>`) +
    `<div class="grid network-main">${card(`<div class="cardhead"><h2>Transaction network</h2><p>${graphMessage}</p></div>
      <div class="graphcontrols"><div class="row">${btn('+ Zoom In','zoom',1,'secondary neutral')}
      ${btn('− Zoom Out','zoom',-1,'secondary neutral')}${btn('Fit to Screen','fit','','secondary neutral')}
      ${btn('Reset Graph','reset-live-graph','','secondary neutral')}${btn(state.neighbors?'Hide neighbors':'Show neighbors','toggleNeighbors','','secondary neutral')}</div></div>
      <div class="graphcanvas">${scope.length ? graph() : '<div class="empty-state">Loading transaction network…</div>'}</div>
      <div class="graphlegend live-legend"><span><i class="dot red"></i>Model flagged</span><span><i class="dot green"></i>Model not flagged</span>
      <span><i class="dot live-dot-yellow"></i>Outside scoring window</span></div>`,'flush')}
      ${card(`<div class="cardhead"><h2>Selected transaction</h2></div><div class="selected-body">
      ${sel ? `<h2>${e(sel.id)}</h2>${knownPill(sel)}
      ${table(['Field','Value'],[['Time step',sel.step],['Risk score',scoreText(sel.score)],['Known class',e(sel.known)],
      ['In-degree',sel.in_degree],['Out-degree',sel.out_degree],['PageRank',scoreText(sel.rank)],
      ['Community',e(sel.community)],['Community size',num(sel.size)]])}` : '<p>Choose a transaction to inspect it.</p>'}
      </div><div class="selected-actions">${sel ? btn('View Community →','nav','members','secondary') : ''}</div>`,'flush')}</div>` +
    `<small>${e(run.model)} · ${e(run.variant)} · Scores are available for steps 35–49.</small>`;
};
members = function () {
  if (state.demo) return baseMembers();
  const list = live.members;
  return heading('Community transactions','Transactions grouped by Louvain community.',btn('Back to network','nav','network','secondary')) +
    card(`<h2>${list ? e(list.id) : 'Select a community from the network'}</h2>
      ${table(['Transaction ID','Time Step','Prediction','Score','Known Label','Actions'],
      (list?.items||[]).map(n=>[e(n.id),n.step,knownPill(n),scoreText(n.score),e(n.known),btn('Explore →','trace-live',n.id,'link')]))}
      ${paging(live.memberPage,list,'member-page')}`);
};
function lineChart(title, axes, points) {
  const xy = points.map(([x,y])=>`${x*100},${100-y*100}`).join(' ');
  return card(`<h3>${e(title)}</h3><p>${e(axes)}</p><div class="plotempty">
    <svg class="live-plot" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="${e(title)}">
    <polyline points="${xy}" fill="none" stroke="#0f766e" stroke-width="2" vector-effect="non-scaling-stroke"/></svg></div>`,'diagnostic');
}
performance = function () {
  if (state.demo) return basePerformance();
  if (!live.analysis) return heading('Model Performance & Evaluation','Train the models to view held-out metrics.') + tabs() +
    btn('Upload Dataset','nav','upload');
  const run = nowRun();
  const comparisons = live.analysis.runs.filter(r=>r.variant === run.variant);
  return heading('Model Performance & Evaluation','Compare scores on the held-out test split.',btn('View protocol','configure')) +
    tabs()+modelControls()+
    stats(metricRows(run).map(([name,value])=>[name,value,'Held-out test set']))+
    card(`<h2>Model comparison</h2>${table(['Model',...metricsNames.map(([,name])=>name)],
      comparisons.map(r=>[e(r.model),...metricsNames.map(([key])=>percent(r.test[key]))]))}`)+
    `<div class="grid two">${card(`<h3>Confusion matrix</h3><p>Validation-selected decision threshold ${thresholdText(run.threshold)}</p>
      ${table(['Actual / Predicted','Licit','Illicit'],[['Licit',num(run.matrix[0]),num(run.matrix[1])],
      ['Illicit',num(run.matrix[2]),num(run.matrix[3])]])}`)}
      ${lineChart('Precision–Recall Curve','Recall (x) · Precision (y)',run.pr)}
      ${lineChart('ROC Curve','False positive rate (x) · True positive rate (y)',run.roc)}
      ${card(`<h3>Temporal split</h3>${table(['Split','Time Steps','Labeled Transactions'],
        [['Train','1–29',num(live.analysis.splits[0])],['Validation','30–34',num(live.analysis.splits[1])],
        ['Test','35–49',num(live.analysis.splits[2])]])}`)}</div>`;
};
compare = function () {
  if (state.demo) return baseCompare();
  if (!live.analysis) return heading('Baseline vs Graph-Enhanced','Train both feature sets on the uploaded data.') + tabs() +
    btn('Upload Dataset','nav','upload');
  const model = models[state.model];
  const [baseline,enhanced] = ['Baseline','Graph-Enhanced'].map(variant =>
    live.analysis.runs.find(r=>r.model === model && r.variant === variant));
  return heading('Baseline vs Graph-Enhanced','Compare feature sets using identical held-out transactions.',btn('View protocol','configure')) +
    tabs()+`<div class="live-run-controls">${field('Model','liveModel',models.map((name,i)=>[i,name]),state.model)}</div>`+
    `<div class="grid two">${card('<h2>Baseline</h2><p>93 local transaction features</p>')}
    ${card('<h2>Graph-Enhanced</h2><p>93 local transaction features + 8 graph features</p>')}</div>`+
    card(`<h2>Test performance</h2>${table(['Metric','Baseline','Graph-Enhanced','Change (percentage points)'],
      metricsNames.map(([key,name])=>{const delta=(enhanced.test[key]-baseline.test[key])*100;
      return [name,percent(baseline.test[key]),percent(enhanced.test[key]),(delta>0?'+':'')+delta.toFixed(2)];}))}`);
};
const baseAct = act;
act = function (action, value) {
  if (action === 'help') {
    dialog('Help & documentation', '<p>Upload the Elliptic features, edges and classes CSVs. Run validation, then start analysis. Your files are processed on this computer.</p><p><a href="/api/health" target="_blank" rel="noopener">Check server status</a></p>');
    return;
  }
  if (action === 'remove-live') return work(async () => {
    await request(apiPath('files/' + value), {method:'DELETE'});
    delete state.files[value];
    resetAnalysis();
    toast('File removed. Upload a replacement to validate again.');
  });
  if (state.demo) return baseAct(action,value);
  if (action === 'start') return startAnalysis();
  if (action === 'configure') {
    dialog('Evaluation protocol', '<p>Training uses time steps 1–29. Validation uses 30–34 and selects the threshold that maximizes F1. Test metrics use the labeled transactions in steps 35–49. Graph features use connections within each time step. Unknown labels stay in the graph and are excluded from training and evaluation.</p><p>Scores cover all transactions in steps 35–49. Model flags are investigation signals.</p>');
    return;
  }
  if (action === 'result-page') {
    state.resultPage = Number(value);
    return refreshView();
  }
  if (action === 'result-detail') {
    const row = live.result?.items.find(item=>item.id === value);
    if (!row) return;
    dialog('Transaction details', table(['Field','Value'],[['Transaction ID',e(row.id)],
      ['Time step',row.step],['Model prediction',predictPill(row)],['Known label',e(row.known)],
      ['Risk score',scoreText(row.score)],['Community',e(row.community)]]) +
      btn('Explore network →','trace-live',row.id));
    return;
  }
  if (action === 'trace-live') {
    if ($('#dialog').open) $('#dialog').close();
    live.anchor = value;
    live.network = null;
    state.networkTime = '';
    go('network');
    return refreshView();
  }
  if (action === 'member-page') {
    live.memberPage = Number(value);
    return refreshView();
  }
  if (action === 'networkFilter') {
    const id = $('[name=networkId]').value.trim();
    const time = $('[name=networkTime]').value;
    const explicit = id !== live.anchor;
    if (time !== state.networkTime && !explicit) live.anchor = '';
    else live.anchor = id;
    state.networkTime = time;
    state.nodeSize = $('[name=nodeSize]').value;
    state.nodeColor = $('[name=nodeColor]').value;
    live.network = null;
    toast('');
    return refreshView();
  }
  if (action === 'reset-live-graph') {
    Object.assign(state,{networkTime:'',zoom:1,neighbors:true,nodeColor:'Model prediction',nodeSize:'PageRank'});
    live.anchor = '';
    live.network = null;
    return refreshView();
  }
  if (action === 'exportResults') {
    if (!live.analysis) return;
    const link = document.createElement('a');
    link.href = resultURL({export:true});
    link.download = 'fraudguard-results.csv';
    link.click();
    return;
  }
  if (action === 'exportNetwork' && live.network) {
    const {edges,nodes} = live.network;
    downloadCSV('fraudguard-network.csv',[['source_id','target_id'],...edges.map(([a,b])=>[nodes[a].id,nodes[b].id])]);
    return;
  }
  if (action === 'nav') {
    if (value === 'members') { live.memberPage = 1; live.members = null; }
    baseAct(action,value);
    return refreshView();
  }
  return baseAct(action,value);
};

document.addEventListener('change', event => {
  const el = event.target;
  if (state.demo || !live.analysis) return;
  if (el.name === 'liveModel' || el.name === 'liveVariant') {
    if (el.name === 'liveModel') state.model = Number(el.value);
    if (el.name === 'liveVariant') state.variant = el.value;
    if (state.model !== 1 && state.variant === 'All provided features') state.variant = 'Baseline';
    live.result = live.network = live.members = null;
    state.resultPage = 1;
    render();
    refreshView();
  } else if (state.page === 'results' && Object.hasOwn(state.filter,el.name)) {
    state.resultPage = 1;
    refreshView();
  }
});
window.addEventListener('hashchange', () => {
  if (live.analysis && !live.busy) refreshView();
});