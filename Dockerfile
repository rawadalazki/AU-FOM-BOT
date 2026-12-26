FROM node:22-alpine

# Install postgresql-client for pg_dump (used by the automatic backup system)
RUN apk add --no-cache ca-certificates postgresql-client

WORKDIR /app

# Install dependencies first for better caching
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Copy the rest of the application code
COPY --chown=node:node . .
ENV NODE_ENV=production
USER node

# Expose the application port
EXPOSE 3000

# Start the application
CMD ["node", "server.js"]
