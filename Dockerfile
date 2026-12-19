# Fabula Docker 镜像
# 用法: docker build -t fabula .
FROM node:22-alpine

WORKDIR /app

# 安装 git（容器内一键在线拉取更新需要）并配置安全目录与忽略权限位差异（避免 chmod +x 造成假脏目录）
RUN apk add --no-cache git \
 && git config --system --add safe.directory /app \
 && git config --system core.fileMode false

# 复制全部受 Git 跟踪的源码与 .git（data/、config.json 等由 .dockerignore 排除）
# 构建期执行一次 git checkout -- . 对齐索引（防止宿主机手改过 docker-compose.yml 等导致容器内工作区变脏）
COPY . /app/
RUN git checkout -- . \
 && chmod +x /app/docker-entrypoint.sh \
 && mkdir -p /app/runtime /app/data \
 && chown -R node:node /app

# 运行时目录与端口
ENV NODE_ENV=production \
    BIND=0.0.0.0 \
    PORT=17381 \
    FABULA_DB_PATH=/app/runtime/writerx.db

EXPOSE 17381

# 数据可持久化挂载: -v /path/to/data:/app/data
VOLUME ["/app/data", "/app/runtime"]

# 非 root 运行：即使容器被突破，也只能动这两个可写目录。
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||17381)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
