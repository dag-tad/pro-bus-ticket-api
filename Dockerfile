# Build stage: install everything, generate the Prisma client, compile.
FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# The Prisma client is generated code and not committed (see .gitignore).
RUN npx prisma generate && npm run build

# Run stage: production dependencies and the compiled app only.
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# Settings come from the environment (see .env.example); no env file is copied.
# Migrations are not run here: deploy them with `npm run prisma:migrate:deploy`
# from a checkout, against a backed-up database.
# Company logos are written here at run time (mount a volume to keep them).
RUN mkdir -p uploads/logos && chown -R node:node uploads
USER node
EXPOSE 3000
CMD ["node", "dist/main"]
