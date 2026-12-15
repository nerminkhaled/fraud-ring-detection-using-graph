# FraudGuard AI — Fraud-Ring Detection Using Graph Analytics

FraudGuard AI is a local web application for detecting fraud rings in cryptocurrency transaction networks. It trains machine learning models on the Elliptic Bitcoin transaction dataset, compares a baseline model against a graph-enhanced model, and lets analysts explore suspicious transactions and their networks in the browser.

The application runs entirely on your own machine. No data leaves your computer.

## What It Does

- Uploads the three Elliptic dataset files (transactions, edges, and classes).
- Validates the uploaded files with eight automated checks.
- Builds a separate transaction graph for every time step and computes eight graph features, including degree, PageRank, clustering, and Louvain community membership.
- Trains Logistic Regression, Random Forest, and XGBoost on the uploaded data.
- Compares a baseline model (93 local features) with a graph-enhanced model (93 local features + 8 graph features).
- Selects the decision threshold that gives the best F1-score on the validation period.
- Shows test metrics, confusion matrices, precision-recall and ROC curves, risk-ranked transactions, and an interactive network explorer.

## How It Works

### 1. Upload

Upload the three CSV files of the Elliptic dataset. Each file can be up to 1 GiB. Files are uploaded in compressed 8 MiB chunks and stored only temporarily, compressed, on your machine while the session is running. Your original files stay with you — the upload is a copy. Sessions expire after 24 hours.

The original Elliptic files are not included in the project folder. Download them separately from the [Elliptic Data Set](https://www.kaggle.com/datasets/ellipticco/elliptic-data-set) on Kaggle:

- `elliptic_txs_features.csv`
- `elliptic_txs_edgelist.csv`
- `elliptic_txs_classes.csv`

To replace an uploaded file, click its **×** button to remove it, then upload the replacement. Keep the same project tab open during upload and training. Use **Export Results** if you want to keep the transaction results after the session closes.

| File | Contents |
| --- | --- |
| Transactions | Transaction ID, time step, and 165 features (`txId, time_step, f1 … f165`). A header using `feature_1 … feature_165` is also accepted. The original Elliptic file has no header. |
| Edges | Transaction links as `txId1, txId2`. |
| Classes | Labels as `txId, class` (`1` / `illicit`, `2` / `licit`, `unknown`). |

The original dataset is available on Kaggle as the Elliptic Data Set. The features file is about 690 MB.

### 2. Validation

**Run Validation** checks the uploaded files before any training:

1. Required columns
2. Duplicate transaction IDs
3. Missing values
4. Invalid edge references
5. Duplicate edges
6. Self-loops
7. Invalid class labels
8. File compatibility (matching IDs, time steps from 1 to 49)

Training only starts when all eight checks pass.

### 3. Analysis

**Start Analysis** trains seven model runs:

| Model | Baseline | Graph-Enhanced | All 165 features |
| --- | --- | --- | --- |
| Logistic Regression | Yes | Yes | No |
| Random Forest | Yes | Yes | Yes |
| XGBoost | Yes | Yes | No |

- **Baseline:** 93 local transaction features (`f1`–`f93`).
- **Graph-Enhanced:** 93 local features + 8 graph features (in-degree, out-degree, total degree, PageRank, clustering, average neighbour degree, component size, community size).
- **All 165 features:** the full feature set, available as a reference run for Random Forest.

Graph features are built per time step, using only edges whose two transactions are in the same time step. Communities are found with the Louvain method.

The data is split by time, so the models are always tested on later transactions than the ones they were trained on:

| Split | Time steps | Used for |
| --- | --- | --- |
| Train | 1–29 | Training the models |
| Validation | 30–34 | Choosing the decision threshold |
| Test | 35–49 | Final evaluation |

Each split must contain both licit and illicit labels. Unknown labels are used to build the transaction graph, but only known labels (licit / illicit) are used for training and evaluation. Results show predictions for transactions in steps 35–49, including transactions whose true label is unknown.

### 4. Results

- **Dashboard:** dataset summary and the best model run, chosen by validation F1-score (then average precision).
- **Risk alerts:** test-period transactions ranked by risk score. Risk bands are High (score ≥ 0.90), Medium (0.75–< 0.90), and Low (< 0.75). Results can be filtered by transaction, time step, prediction, risk, and community, and exported as CSV.
- **Network explorer:** the neighbourhood of a selected transaction (up to two hops), the direction of its links, and its Louvain community, with its community members listed.
- **Model Performance & Evaluation:** for each model and feature set, Precision, Recall, F1-score, Average Precision, and Accuracy on the test period, with the confusion matrix and the precision-recall and ROC curves, plus a side-by-side comparison of Baseline vs. Graph-Enhanced.

## Architecture

This version is a Node.js + Python application with MongoDB — different from the standalone FastAPI version of the project:

- **Backend:** Node.js (≥ 20) with Express and Mongoose. It serves the frontend, owns the HTTP API, manages uploads, deletion, and the analysis stages, and stores session data, validation results, and analysis reports in MongoDB.
- **Python worker:** a separate Python process (`ml/worker.py`) started by the Node server. It takes validation and training requests from Express and returns predictions and results. It does all dataset loading, validation, graph building, and model training, and talks to Node over JSON lines. It is never exposed directly.
- **Frontend:** static HTML, CSS, and vanilla JavaScript (`frontend/index.html`, `app.js`, `live.js`, `styles.css`), served by the Express server. It covers upload, transaction details, the graph, metrics, and model comparison. No separate frontend build step.
- **Notebook:** `notebook/FraudGuard-AML.ipynb` is a reference copy of the Colab notebook for the training settings, without cell outputs.

### API (main endpoints)

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Server and database status |
| `POST` | `/api/sessions` | Create a new analysis session |
| `POST` / `PUT` / `POST …/finish` | `/api/:sid/files/:kind` | Chunked upload of `transactions`, `classes`, or `edges` |
| `POST` | `/api/:sid/jobs/validate` | Run the eight validation checks |
| `POST` | `/api/:sid/jobs/analyze` | Train the seven model runs |
| `GET` | `/api/:sid/job` | Current job status |
| `GET` | `/api/:sid/results` | Risk-ranked results (or CSV export) |
| `GET` | `/api/:sid/network` | Network neighbourhood of a transaction |
| `GET` | `/api/:sid/members` | Members of a transaction's community |

## Getting Started (Windows, local run)

### Requirements

- Windows 10 or 11
- Node.js 20 or newer
- Python 3.11 or 3.12, installed with **Add Python to PATH** enabled
- MongoDB Community Server installed (the starter script finds `mongod` on PATH or under `Program Files\MongoDB\Server`)
- An internet connection on first run, to install the project libraries

### Run (local)

1. Clone the repository (or unzip the project folder, if you have it as a zip):

   ```bash
   git clone https://github.com/nerminkhaled/fraud-ring-detection-using-graph.git
   cd fraud-ring-detection-using-graph
   ```

2. Install the Node dependencies:

   ```bash
   npm install --omit=dev
   ```

3. Install the Python libraries. On first run this needs an internet connection and takes a few minutes. Using a virtual environment is recommended:

   ```bash
   python -m venv .venv
   .venv\Scripts\python.exe -m pip install -r requirements.txt
   ```

   Or, without a virtual environment:

   ```bash
   python -m pip install -r requirements.txt
   ```

4. Start the application:

   ```bash
   .venv\Scripts\python.exe start-local.py
   ```

   Or, without a virtual environment:

   ```bash
   python start-local.py
   ```

   Leave the terminal window open while you use the application.

5. The interface opens automatically at http://127.0.0.1:8766. If the browser does not open on its own, open the link yourself in Edge or Chrome.

`start-local.py` starts its own local MongoDB on port `27038`, with data in `.local/mongo`, and the web server on port `8766`. If `MONGO_URI` is already set, it uses that database instead of starting a local one. If the runtimes are installed, the starter opens a dedicated local MongoDB instance for this project.

### Using the application

1. Choose **Upload Dataset** and upload the three Elliptic files.
2. Click **Run Validation**, then **Start Analysis**.
3. After the analysis finishes, choose the model and feature set from the results.
4. View the **Network** and **Performance** pages, and export the results as CSV if you want to keep them.

### Run with Docker (alternative)

```bash
docker compose up --build
```

Then open http://127.0.0.1:8766.

Docker starts two services: `mongo` (MongoDB 7) and `fraudguard` (the Node + Python app, port `8766`). Stop it with `docker compose down`.

> Note: this version was tested with both the direct local run and Docker (`docker compose up --build`), including dataset upload, validation and analysis.
> This option only requires Docker Desktop (or Docker Engine with Compose) running — Node.js, Python and MongoDB do not need to be installed separately. The first build downloads the base images and the Python/Node libraries, so it can take several minutes and needs an internet connection. Later starts are fast: run `docker compose up` without `--build`. Avoid `docker compose down -v` unless you want to delete the MongoDB data volume.

### Run manually — Node server only (alternative)

If MongoDB is already running, you can start the Node server directly, without `start-local.py`:

```bash
npm install --omit=dev
python -m pip install -r requirements.txt
node server/index.js
```

Then open http://127.0.0.1:8766.

Make sure MongoDB is running first, or set `MONGO_URI` (default: `mongodb://127.0.0.1:27017/fraudguard_local`). Useful environment variables: `PORT` (default `8766`), `HOST` (default `127.0.0.1`), `FRAUDGUARD_PYTHON` (Python interpreter for the worker), `UPLOAD_ROOT` (temporary upload folder).

## Testing Without the Full Dataset

Downloading the full Elliptic dataset takes time, so a small synthetic sample can be used for a quick test run. The sample must cover all 49 time steps, with both licit and illicit labels in each of the train (1–29), validation (30–34), and test (35–49) splits, or validation and analysis will refuse to run.

Synthetic data is for testing the application only. Its results are not Elliptic results and must not be presented as real evaluation figures.

## Project Structure

```
fraud-ring-detection-using-graph/
├── frontend/
│   ├── index.html     # Application shell
│   ├── app.js         # Application bootstrap
│   ├── live.js        # Upload, validation, results, and network logic
│   └── styles.css     # Application styling
├── ml/
│   ├── modeling.py    # Dataset loading, graph features, model training
│   └── worker.py      # Python worker process (used by the Node server)
├── notebook/
│   └── FraudGuard-AML.ipynb   # Original analysis notebook
├── server/
│   ├── index.js       # Express server, sessions, uploads, jobs, API
│   └── worker.js      # Spawns and talks to the Python worker
├── Dockerfile         # Node 22 + Python image for the app
├── compose.yaml       # App + MongoDB 7 services
├── package.json       # Node dependencies (Express, Mongoose)
├── requirements.txt   # Python dependencies
└── start-local.py     # Starts local MongoDB + Node server on Windows (run with python start-local.py)
```

### Main dependencies

- Express and Mongoose — web server and MongoDB sessions
- pandas and NumPy — data handling
- scikit-learn — Logistic Regression and Random Forest
- XGBoost — gradient-boosted trees
- NetworkX — graph features and Louvain communities
- SciPy — numerical routines

Python versions are pinned in `requirements.txt` (NumPy 2.2.1, pandas 2.2.3, NetworkX 3.6.1, SciPy 1.17.1, scikit-learn 1.9.0, XGBoost 3.2.0).

## Notes and Limitations

- This is a local preview for analysis and discussion. It is not a production fraud detection system.
- Results depend entirely on the data you upload. A model trained on synthetic test data only shows that the pipeline works.
- The application trains models from scratch on every analysis run; there is no pre-trained model bundled with it.
- Predictions are investigation leads, not proof of fraud. Any flagged transaction needs human review before action.
- Nodes in the graph are transactions, not accounts. A community of transactions is a pattern worth investigating, not a proven fraud ring.

## UI
<img width="1280" height="580" alt="image" src="https://github.com/user-attachments/assets/bd818ba9-c2a4-4fdf-9fb4-a63cd3e1ec57" />

<img width="1280" height="584" alt="image" src="https://github.com/user-attachments/assets/d6b0db9f-cae2-48f8-9a01-c5fbc2941a70" />



