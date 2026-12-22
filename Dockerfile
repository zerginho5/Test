FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY app.js index.html ./
COPY channels ./channels

EXPOSE 3000

CMD ["node", "app.js"]
