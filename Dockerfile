FROM docker.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
RUN apk add --no-cache su-exec && mkdir /data && chown 99:100 /data && chmod 700 /data
WORKDIR /app
COPY entrypoint.sh printer.pem LICENSE* ./
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts
COPY index.html favicon.png ui.css *.js ./
VOLUME ["/data"]
EXPOSE 9464 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node","main.js"]
