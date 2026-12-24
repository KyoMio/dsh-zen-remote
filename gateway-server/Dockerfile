# Zen Remote 网关服务端：多阶段构建（构建上下文为仓库根目录，以便编译 packages/shared-protocol）。
#   builder：装全量依赖，tsc 编译共享协议 + 后端 + vite 产出 dist/public 控制台；
#   prod-deps：单独装生产依赖（node_modules），避免 runner 内运行 corepack/pnpm 残留缓存；
#   runner：移除无用的全局包管理器，以非 root 用户跑
#   `node --experimental-sqlite dist/bootstrap.js`，数据落挂载卷 /data。
# 端口：19393/tcp（HTTP+WS+控制台）、19393/udp（STUN 主口）、19394/udp（STUN 辅口）。
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder
WORKDIR /app
# pnpm-workspace.yaml 必须随 manifest 一起进镜像：pnpm ≥10 的构建脚本裁决
# （allowBuilds）住在那里，少这一份 install 会因 ERR_PNPM_IGNORED_BUILDS 退出 1
COPY gateway-server/package.json gateway-server/pnpm-lock.yaml gateway-server/pnpm-workspace.yaml ./gateway-server/
RUN corepack enable && corepack prepare pnpm@11 --activate
RUN pnpm --dir gateway-server install --frozen-lockfile
COPY packages/shared-protocol ./packages/shared-protocol
COPY gateway-server ./gateway-server
RUN pnpm --dir gateway-server build

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS prod-deps
WORKDIR /app
COPY gateway-server/package.json gateway-server/pnpm-lock.yaml gateway-server/pnpm-workspace.yaml ./gateway-server/
RUN corepack enable && corepack prepare pnpm@11 --activate \
    && pnpm --dir gateway-server install --prod --frozen-lockfile

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runner
ENV NODE_ENV=production \
    ZR_GATEWAY_DATA_DIR=/data \
    ZR_GATEWAY_CERT_DIR=/certs
WORKDIR /app
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /opt/yarn* \
           /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && addgroup -S zr && adduser -S -G zr zr
COPY --from=builder /app/gateway-server/package.json ./
COPY --from=prod-deps /app/gateway-server/node_modules ./node_modules
COPY --from=builder /app/gateway-server/dist ./dist
# /data 与 /certs 卷的属主必须在切到非 root 之前建好：匿名卷首挂时会原样拷贝这一层
# 的属主信息，否则 USER zr 写不了 master.key / gateway.sqlite / 上传证书（Linux 上必现）
RUN mkdir -p /data /certs && chown -R zr:zr /data /certs
VOLUME ["/data", "/certs"]
EXPOSE 19393/tcp 19393/udp 19394/udp
USER zr
CMD ["node", "--experimental-sqlite", "dist/bootstrap.js"]
