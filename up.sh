#!/usr/bin/env bash
set -euo pipefail

echo "=========================================================="
echo "          🚀 Launching Mini-Dokploy PaaS Stack           "
echo "=========================================================="

NETWORK_NAME="mini-dokploy-net"
STACK_NAME="mini-dokploy"

mkdir -p ./data ./build_workspace

# Check Docker availability
if command -v docker &> /dev/null; then
  echo "[1/4] Checking Docker Swarm Mode..."
  SWARM_STATE=$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null || echo "inactive")

  if [ "$SWARM_STATE" != "active" ]; then
    echo "Initializing Docker Swarm..."
    docker swarm init 2>/dev/null || true
  fi

  echo "[2/4] Verifying Overlay Ingress Network ($NETWORK_NAME)..."
  if ! docker network ls --format '{{.Name}}' | grep -wq "$NETWORK_NAME"; then
    docker network create --driver overlay --attachable "$NETWORK_NAME"
  fi

  echo "[3/5] Building Mini-Dokploy Docker Image..."
  docker build -t mini-dokploy:latest .

  echo "[4/5] Creating the initial administrator if this is a fresh install..."
  DATA_VOLUME="${STACK_NAME}_mini-dokploy-data"
  if [ ! -f ./.env ]; then
    echo "A .env file is required for Docker mode. Copy .env.example to .env and set the bootstrap account credentials."
    exit 1
  fi
  BOOTSTRAP_ENV_ARGS=(--env-file ./.env)
  docker volume create "$DATA_VOLUME" >/dev/null
  docker run --rm \
    --volume "$DATA_VOLUME:/data" \
    "${BOOTSTRAP_ENV_ARGS[@]}" \
    --env DATABASE_URL=/data/mini-dokploy.db \
    mini-dokploy:latest npx tsx scripts/seed.ts

  echo "[5/5] Deploying Stack via Docker Stack Deploy..."
  docker stack deploy -c docker-compose.swarm.yml "$STACK_NAME"

  echo ""
  echo "=========================================================="
  echo "  ✅ Mini-Dokploy & Traefik are LIVE on Docker Swarm!     "
  echo "=========================================================="
  echo "  • Control Plane:     http://localhost:3000"
  echo "  • Traefik Ingress:   http://mini-dokploy.127.0.0.1.sslip.io"
  echo "=========================================================="
  echo ""
  echo "To view service status:  docker stack services $STACK_NAME"
  echo "To view live logs:       docker service logs -f ${STACK_NAME}_mini-dokploy"
else
  echo "Creating the initial administrator if this is a fresh install..."
  npx tsx --import dotenv/config scripts/seed.ts
  echo ""
  echo "⚠️  Docker daemon not detected in PATH on this host."
  echo "Starting the control plane for local development; deployments require Docker Swarm."
  echo ""
  echo "  • Control Plane: http://localhost:3000"
  if [ ! -d ".next" ] || [ ! -f "dist/server.cjs" ]; then
    echo "Compiling Next.js application & server bundles..."
    npm run build
  fi
  # Clean up any stale process occupying port 3000
  if lsof -ti :3000 &> /dev/null; then
    echo "Stopping existing instance on port 3000..."
    kill -9 $(lsof -ti :3000) 2>/dev/null || true
    sleep 1
  fi
  npm run start
fi
