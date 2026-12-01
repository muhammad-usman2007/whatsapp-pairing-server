FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY server.js .env.example ./
COPY public ./public
RUN mkdir -p sessions
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
