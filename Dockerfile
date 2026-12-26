FROM docker.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && apk add --no-cache su-exec
COPY index.html favicon.png ui.css *.js printer.pem LICENSE* ./
COPY entrypoint.sh ./
RUN mkdir /data && chown 99:100 /data && chmod 700 /data
VOLUME ["/data"]
EXPOSE 9464 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node","main.js"]
