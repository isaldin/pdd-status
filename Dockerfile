# Сервис целиком в одном контейнере: Chrome с окном под Xvfb, таймер, бот и страница.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

ARG TARGETARCH
WORKDIR /app

COPY package.json package-lock.json ./
# tsx нужен в рантайме, поэтому ставим и dev-зависимости.
# Google Chrome есть только для amd64; на arm64 browser.ts сам берёт Chromium из образа.
RUN npm ci --no-audit --no-fund \
 && if [ "$TARGETARCH" = "amd64" ]; then npx playwright install --with-deps chrome; fi \
 && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh

# В образе pwuser = 1001 (1000 занят ubuntu). Переводим его на 1000, чтобы ./data на хосте
# принадлежала обычному первому пользователю и не требовала sudo chown.
RUN userdel -r ubuntu 2>/dev/null; \
    groupmod -g 1000 pwuser && usermod -u 1000 -g 1000 pwuser \
 && mkdir -p /app/data && chown -R pwuser:pwuser /app /home/pwuser
USER pwuser

ENV DATA_DIR=/app/data DISPLAY=:99
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "--import", "tsx", "src/main.ts"]
