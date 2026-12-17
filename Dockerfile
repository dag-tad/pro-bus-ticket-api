FROM node:22-alpine 

WORKDIR /app

COPY package*.json ./
COPY yarn.lock* ./

RUN npm i

COPY . .

# The Prisma client is generated code and not committed (see .gitignore).
RUN npx prisma generate

EXPOSE 3000

CMD ["npm", "start"]
