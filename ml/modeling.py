"""Elliptic processing and model settings adapted from notebook/FraudGuard-AML.ipynb."""
import csv
import gzip
import io

import networkx as nx
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score, average_precision_score, confusion_matrix, f1_score,
    precision_recall_curve, precision_score, recall_score, roc_curve,
)
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from xgboost import XGBClassifier

SEED, TRAIN_END, VAL_END = 42, 29, 34
LOCAL = [f"f{i}" for i in range(1, 94)]
FEATURES = [f"f{i}" for i in range(1, 166)]
GRAPH = ["in_deg", "out_deg", "total_deg", "pagerank", "clustering",
         "avg_nbr_deg", "component_size", "community_size"]
NAMES = {
    "transactions": ["txId", "time_step", *FEATURES],
    "edges": ["txId1", "txId2"],
    "classes": ["txId", "class"],
}
MODELS = ["Logistic Regression", "Random Forest", "XGBoost"]
VARIANTS = {"Baseline": LOCAL, "Graph-Enhanced": LOCAL + GRAPH,
            "All provided features": FEATURES}
CHECKS = ["Required columns", "Duplicate transaction IDs", "Missing values",
          "Invalid edge references", "Duplicate edges", "Self-loops",
          "Invalid class labels", "File compatibility"]
LABELS = {"1": 1, "2": 0, "illicit": 1, "licit": 0}
WORKERS = 4


class DataError(ValueError):
    pass


def read_preview(path, kind):
    with gzip.open(path, "rt", encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream)
        first = next(reader, [])
        header = bool(first and first[0].strip().lower() in
                      ("txid", "txid1", "transaction_id", "source_id"))
        rows = [] if header else [first]
        for row in reader:
            if row:
                rows.append(row)
            if len(rows) == 3:
                break
    if len(first) != len(NAMES[kind]) or (kind != "transactions" and not header):
        raise DataError(f"{kind}: expected {len(NAMES[kind])} columns and the Elliptic schema.")
    if header:
        actual = [s.strip().lower() for s in first]
        alternatives = {
            "transactions": [["txid", "time_step", *FEATURES],
                             ["transaction_id", "time_step", *[f"feature_{i}" for i in range(1, 166)]]],
            "edges": [["txid1", "txid2"], ["source_id", "target_id"]],
            "classes": [["txid", "class"], ["transaction_id", "class"]],
        }
        if actual not in alternatives[kind]:
            raise DataError(f"{kind}: the column headers do not match the Elliptic schema.")
    if not rows or any(len(row) != len(first) for row in rows):
        raise DataError(f"{kind}: expected at least one complete data row.")
    return {"headers": first if header else NAMES[kind], "rows": rows, "header": header}


def load_dataset(paths, preview, update=lambda message: None):
    update("Reading the transaction features")
    frames = {}
    for kind in NAMES:
        columns = NAMES[kind]
        types = {"txId": "string", "txId1": "string", "txId2": "string", "class": "string",
                 "time_step": "float64", **dict.fromkeys(FEATURES, "float64")}
        try:
            pieces = []
            with pd.read_csv(paths[kind], compression="gzip", encoding="utf-8-sig",
                             header=0 if preview[kind]["header"] else None, dtype=types,
                             chunksize=12000, index_col=False, names=columns) as reader:
                for chunk in reader:
                    pieces.append(chunk)
            frames[kind] = pd.concat(pieces, ignore_index=True)
        except (ValueError, UnicodeError, EOFError) as exc:
            raise DataError(f"{kind}: invalid CSV content or nonnumeric feature values.") from exc

    feat, edges, classes = (frames[k] for k in NAMES)
    for frame, cols in ((feat, ["txId"]), (classes, ["txId", "class"]), (edges, ["txId1", "txId2"])):
        for col in cols:
            frame[col] = frame[col].str.strip()
    classes["class"] = classes["class"].str.lower()
    steps = feat.time_step
    ids = pd.Index(feat.txId)
    duplicate_ids = int(feat.txId.duplicated().sum() + classes.txId.duplicated().sum())
    missing = int(sum(frame.isna().any(axis=1).sum() for frame in (feat, classes, edges)))
    missing += int(sum(frame[col].eq("").sum() for frame, col in
                       ((feat, "txId"), (classes, "txId"), (edges, "txId1"), (edges, "txId2"))))
    bad_edges = int((~edges.txId1.isin(ids) | ~edges.txId2.isin(ids)).sum())
    duplicate_edges = int(edges.duplicated().sum())
    self_loops = int(edges.txId1.eq(edges.txId2).sum())
    bad_labels = int((~classes["class"].isin([*LABELS, "unknown"])).sum())
    incompatible = int((~np.isfinite(steps) | (steps % 1 != 0) | (steps < 1) | (steps > 49)).sum())
    incompatible += len(ids.difference(classes.txId)) + len(pd.Index(classes.txId).difference(ids))
    errors = [0, duplicate_ids, missing, bad_edges, duplicate_edges, self_loops,
              bad_labels, incompatible]
    if any(errors):
        return None, {"errors": errors}

    feat["time_step"] = steps.astype("int16")
    feat.set_index("txId", inplace=True)
    feat["label"] = classes.set_index("txId")["class"].map(LABELS).reindex(feat.index)
    feat.replace([np.inf, -np.inf], np.nan, inplace=True)
    counts = feat.time_step.value_counts().sort_index()
    summary = {"n": len(feat), "edges": len(edges), "licit": int(feat.label.eq(0).sum()),
               "illicit": int(feat.label.eq(1).sum()), "unknown": int(feat.label.isna().sum()),
               "steps": len(counts), "bars": counts.tolist(), "times": counts.index.tolist()}
    return (feat, edges), {"errors": errors, "summary": summary}


def graph_features(feat, edges):
    source = edges.txId1.map(feat.time_step)
    target = edges.txId2.map(feat.time_step)
    valid = source.eq(target) & edges.txId1.ne(edges.txId2)
    temporal_edges = edges.loc[valid].drop_duplicates().assign(time_step=source[valid])
    grouped = {step: block for step, block in temporal_edges.groupby("time_step")}
    graphs, chunks = {}, []
    for step, block in feat.groupby("time_step", sort=True):
        graph = nx.DiGraph()
        if step in grouped:
            graph.add_edges_from(grouped[step][["txId1", "txId2"]].itertuples(index=False, name=None))
        graph.add_nodes_from(block.index)
        graphs[int(step)] = graph
        undirected = graph.to_undirected()
        component = {n: len(group) for group in nx.connected_components(undirected) for n in group}
        communities = (nx.community.louvain_communities(undirected, seed=SEED)
                       if graph.number_of_edges() else [{n} for n in graph])
        membership = {n: (f"{step}:{i}", len(group))
                      for i, group in enumerate(communities) for n in group}
        part = pd.DataFrame(index=pd.Index(list(graph), name="txId"))
        part["in_deg"] = pd.Series(dict(graph.in_degree()))
        part["out_deg"] = pd.Series(dict(graph.out_degree()))
        part["total_deg"] = part.in_deg + part.out_deg
        part["pagerank"] = pd.Series(nx.pagerank(graph, max_iter=500)) * len(graph)
        part["clustering"] = pd.Series(nx.clustering(undirected))
        part["avg_nbr_deg"] = pd.Series(nx.average_neighbor_degree(undirected))
        part["component_size"] = pd.Series(component)
        part["community_id"] = [membership[node][0] for node in part.index]
        part["community_size"] = [membership[node][1] for node in part.index]
        chunks.append(part)
    return pd.concat(chunks).reindex(feat.index), graphs


def build_model(name, weight):
    if name == MODELS[0]:
        return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(),
                             LogisticRegression(max_iter=2000, class_weight="balanced", random_state=SEED))
    if name == MODELS[1]:
        model = RandomForestClassifier(n_estimators=300, class_weight="balanced_subsample",
                                       n_jobs=WORKERS, random_state=SEED)
    else:
        model = XGBClassifier(n_estimators=400, max_depth=6, learning_rate=.05,
                              subsample=.8, colsample_bytree=.8, scale_pos_weight=weight,
                              eval_metric="aucpr", n_jobs=WORKERS, random_state=SEED)
    return make_pipeline(SimpleImputer(strategy="median"), model)


def select_threshold(y, probabilities):
    precision, recall, thresholds = precision_recall_curve(y, probabilities)
    f1 = 2 * precision[:-1] * recall[:-1] / np.maximum(precision[:-1] + recall[:-1], 1e-12)
    return float(thresholds[np.argmax(f1)])


def metrics(y, probability, threshold):
    flagged = probability >= threshold
    return {"precision": precision_score(y, flagged, zero_division=0),
            "recall": recall_score(y, flagged, zero_division=0),
            "f1": f1_score(y, flagged, zero_division=0),
            "ap": average_precision_score(y, probability),
            "accuracy": accuracy_score(y, flagged)}


def points(x, y):
    indexes = np.linspace(0, len(x) - 1, min(200, len(x)), dtype=int)
    return [[float(x[i]), float(y[i])] for i in indexes]


def analyze(data, update):
    feat, edges = data
    update("Checking chronological train, validation and test splits")
    known = feat.label.notna()
    train = known & feat.time_step.le(TRAIN_END)
    val = known & feat.time_step.gt(TRAIN_END) & feat.time_step.le(VAL_END)
    test = known & feat.time_step.gt(VAL_END)
    for mask, interval in zip((train, val, test), ("1–29", "30–34", "35–49")):
        if feat.loc[mask, "label"].nunique() != 2:
            raise DataError(f"Time steps {interval} need both licit and illicit labels.")
    update("Building per-time-step graphs and Louvain communities")
    graph, graphs = graph_features(feat, edges)
    y_train, y_val, y_test = (feat.loc[mask, "label"].astype(int) for mask in (train, val, test))
    score_scope = feat.time_step.gt(VAL_END)
    results, predictions = [], {}
    for name in MODELS:
        variants = list(VARIANTS) if name == MODELS[1] else list(VARIANTS)[:2]
        for variant in variants:
            update(f"Training {name} · {variant} ({len(results) + 1}/7)")
            cols = VARIANTS[variant]
            source = (pd.concat([feat[LOCAL], graph[GRAPH]], axis=1)
                      if variant == "Graph-Enhanced" else feat)
            estimator = build_model(name, (y_train == 0).sum() / (y_train == 1).sum())
            estimator.fit(source.loc[train, cols], y_train)
            valid_scores = estimator.predict_proba(source.loc[val, cols])[:, 1]
            threshold = select_threshold(y_val, valid_scores)
            scores = pd.Series(estimator.predict_proba(source.loc[score_scope, cols])[:, 1],
                               index=feat.index[score_scope])
            test_scores = scores.reindex(y_test.index).to_numpy()
            precision, recall, _ = precision_recall_curve(y_test, test_scores)
            fpr, tpr, _ = roc_curve(y_test, test_scores)
            tn, fp, fn, tp = confusion_matrix(y_test, test_scores >= threshold, labels=[0, 1]).ravel()
            results.append({"model": name, "variant": variant, "threshold": threshold,
                            "validation": metrics(y_val, valid_scores, threshold),
                            "test": metrics(y_test, test_scores, threshold),
                            "matrix": [int(v) for v in (tn, fp, fn, tp)],
                            "pr": points(recall, precision), "roc": points(fpr, tpr),
                            "scored": len(scores), "flagged": int(scores.ge(threshold).sum()),
                            "high": int(scores.ge(.9).sum())})
            predictions[(name, variant)] = scores
    selected = max((r for r in results if r["variant"] != "All provided features"),
                   key=lambda r: (r["validation"]["f1"], r["validation"]["ap"]))
    profiles = feat[["time_step", "label"]].join(graph)
    return {"runs": results, "best": selected, "splits": [int(mask.sum()) for mask in (train, val, test)],
            "communities": int(graph.community_id.nunique())}, profiles, graphs, predictions

