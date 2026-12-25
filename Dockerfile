FROM docker.io/library/node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY *.js printer.pem LICENSE* ./
USER node
EXPOSE 9464
CMD ["node","main.js"]
