# Dockerfile for TonPlay Automation Server

FROM node:20-alpine

WORKDIR /app

# Copy package files first (better Docker layer caching)
COPY package.json ./

# Install dependencies
RUN npm install --production

# Copy source files
COPY server.js ./

# The server is a background worker — expose a minimal port
# so Fly.io health checks pass
EXPOSE 3000

CMD ["node", "server.js"]