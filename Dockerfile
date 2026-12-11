FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv libgomp1 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN python3 -m venv /opt/fraudguard-python && /opt/fraudguard-python/bin/pip install --no-cache-dir -r requirements.txt
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server ./server
COPY ml ./ml
COPY frontend ./frontend
ENV FRAUDGUARD_PYTHON=/opt/fraudguard-python/bin/python HOST=0.0.0.0 PORT=8766
EXPOSE 8766
CMD ["node", "server/index.js"]
