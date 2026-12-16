FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DB_PATH=/data/chainmind.db
WORKDIR /app
COPY package.json package-lock.json ./
RUN chmod a+r package.json package-lock.json
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY docs ./docs
RUN chmod -R a+rX /app
USER node
EXPOSE 8787
CMD ["node", "src/main.ts"]
