FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY config ./config

ENV NODE_ENV=production
ENV PORT=3000
ENV ENABLE_PLAYGROUND=false

EXPOSE 3000
CMD ["npm", "start"]
