FROM node:18-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --production
COPY server.js session-manager.js conversation-tracker.js ./
COPY public/ ./public/

# Default Claude dir mount point
ENV CLAUDE_DIR=/data/.claude
ENV PORT=3456

EXPOSE 3456

CMD ["node", "server.js"]
