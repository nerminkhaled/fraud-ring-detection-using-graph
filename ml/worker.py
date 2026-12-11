"""Private model worker. Express owns the public HTTP API and uploaded bytes."""
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import traceback

import networkx as nx
import numpy as np

from modeling import DataError, NAMES, analyze, load_dataset, read_preview

ROOT = Path(sys.argv[1]).resolve()
DATA = {}
RESULTS = {}


def get_result(key, model, variant):
    if key not in RESULTS:
        raise DataError("Run analysis first.")
    report, profiles, graphs, predictions = RESULTS[key]
    run = next((r for r in report["runs"] if (r["model"], r["variant"]) == (model, variant)), None)
    if run is None:
        raise DataError("Model variant unavailable.")
    return run, profiles, graphs, predictions[(model, variant)]


def filtered_predictions(profiles, scores, threshold, search, step, prediction, risk, community, sort):
    rows = profiles.loc[scores.index, ["time_step", "label", "community_id"]].assign(score=scores)
    rows["prediction"] = np.where(rows.score.ge(threshold), "Illicit", "Licit")
    rows["risk"] = np.where(rows.score.ge(.9), "High", np.where(rows.score.ge(.75), "Medium", "Low"))
    if search:
        rows = rows[rows.index.str.contains(search, regex=False, case=False)]
    if step:
        rows = rows[rows.time_step.eq(step)]
    if prediction:
        rows = rows[rows.prediction.eq(prediction)]
    if risk:
        rows = rows[rows.risk.eq(risk)]
    if community:
        rows = rows[rows.community_id.eq(community)]
    return rows.sort_values("score", ascending=sort == "asc", kind="stable")


def results(key, model: str, variant: str, search: str = "", step: int = 0,
            prediction: str = "", risk: str = "", community: str = "", sort: str = "desc",
            page: int = 1, export: bool = False):
    run, profiles, _, scores = get_result(key, model, variant)
    rows = filtered_predictions(profiles, scores, run["threshold"], search, step, prediction, risk, community, sort)
    if export:
        path = ROOT / key / "export.csv"
        rows.to_csv(path, header=["time_step", "known_label", "community_id", "score",
                                  "prediction", "risk"], index_label="transaction_id")
        return {"csv": path.name}
    start = (max(1, page) - 1) * 25
    items = [{"id": idx, "step": int(r.time_step), "community": r.community_id,
              "score": float(r.score), "prediction": r.prediction, "risk": r.risk,
              "known": "Unknown" if np.isnan(r.label) else "Illicit" if r.label == 1 else "Licit"}
             for idx, r in rows.iloc[start:start + 25].iterrows()]
    return {"total": len(rows), "items": items}


def node_info(node, profiles, scores, threshold):
    p = profiles.loc[node]
    score = float(scores.loc[node]) if node in scores.index else None
    return {"id": node, "step": int(p.time_step), "score": score,
            "flag": score >= threshold if score is not None else None, "community": p.community_id,
            "size": int(p.community_size), "in_degree": int(p.in_deg), "out_degree": int(p.out_deg),
            "rank": float(p.pagerank),
            "known": "Unknown" if np.isnan(p.label) else "Illicit" if p.label == 1 else "Licit"}


def network(key, model: str, variant: str, node: str = "", step: int = 0):
    run, profiles, graphs, scores = get_result(key, model, variant)
    if node and node not in profiles.index:
        raise DataError("Transaction ID was not found.")
    if node and step and profiles.at[node, "time_step"] != step:
        raise DataError("The selected transaction belongs to a different time step.")
    if not node:
        pool = profiles[profiles.time_step.eq(step)] if step else profiles.loc[scores.index]
        if pool.empty:
            raise DataError("No transactions at the selected time step.")
        existing = scores.reindex(pool.index).dropna()
        flagged = existing[existing.ge(run["threshold"])]
        connected = flagged[pool.total_deg.reindex(flagged.index).ge(15)]
        candidates = flagged.index if len(flagged) else pool.index
        node = connected.idxmax() if len(connected) else pool.loc[candidates, "total_deg"].idxmax()
    graph = graphs[int(profiles.at[node, "time_step"])]
    neighbors = list(nx.bfs_tree(graph.to_undirected(as_view=True), node, depth_limit=2))[:36]
    view = graph.subgraph(neighbors)
    pos = nx.spring_layout(view, seed=42)
    nodes = [dict(node_info(n, profiles, scores, run["threshold"]),
                  x=float(pos[n][0]), y=float(pos[n][1])) for n in neighbors]
    indexes = {n: i for i, n in enumerate(neighbors)}
    return {"nodes": nodes, "edges": [[indexes[a], indexes[b]] for a, b in view.edges]}


def members(key, model: str, variant: str, node: str, page: int = 1):
    run, profiles, _, scores = get_result(key, model, variant)
    if node not in profiles.index:
        raise DataError("Transaction ID was not found.")
    community = profiles.at[node, "community_id"]
    rows = profiles.index[profiles.community_id.eq(community)]
    start = (max(1, page) - 1) * 25
    return {"id": community, "total": len(rows),
            "items": [node_info(n, profiles, scores, run["threshold"]) for n in rows[start:start + 25]]}



def handle(command, update):
    key, action = command["key"], command["action"]
    folder = ROOT / key
    if action == "preview":
        kind = command["kind"]
        try:
            return read_preview(folder / f"{kind}.pending.gz", kind)
        except (OSError, UnicodeError, EOFError, ValueError) as error:
            raise DataError(str(error)) from error
    if action == "reset":
        DATA.pop(key, None)
        RESULTS.pop(key, None)
        return {}
    if action == "validate":
        DATA.pop(key, None)
        RESULTS.pop(key, None)
        files = {kind: folder / f"{kind}.csv.gz" for kind in NAMES}
        data, validation = load_dataset(files, command["files"], update)
        if data is not None:
            DATA[key] = data
        return validation
    if action == "analyze":
        if key not in DATA:
            raise DataError("Validate the CSV files first.")
        result = analyze(DATA[key], update)
        result[0]["completed"] = datetime.now(timezone.utc).isoformat()
        RESULTS[key] = result
        return {"analysis": result[0]}
    return {"results": results, "network": network, "members": members}[action](key, **command["filters"])


def send(request_id, **message):
    print(json.dumps({"id": request_id, **message}, allow_nan=False), flush=True)


for line in sys.stdin:
    command = json.loads(line)
    request_id = command["id"]
    try:
        output = handle(command, lambda message: send(request_id, progress=message))
        send(request_id, result=output)
    except DataError as exc:
        send(request_id, error=str(exc), status=422)
    except Exception:
        traceback.print_exc(file=sys.stderr)
        send(request_id, error="Model worker failed. Check the server console.", status=500)
