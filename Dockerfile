FROM docker.io/library/node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY index.html ui.css *.js printer.pem LICENSE* ./
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
EXPOSE 9464 8080
CMD ["node","main.js"]
