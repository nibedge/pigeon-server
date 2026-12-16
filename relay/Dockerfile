# Pigeon 自建加密中继的镜像。只放一个文件：打包好的 pigeon-relay.mjs，不装任何依赖。
#
#   cd server && node relay/build.mjs          # 或者把从 /tools/pigeon-relay.mjs 下载、核对过校验和的文件放进 relay/dist/
#   docker build -t pigeon-relay relay
#   docker run -d --name pigeon-relay --restart unless-stopped -p 8080:8080 \
#     -v "$PWD:/data" --user "$(id -u):$(id -g)" -e TZ=Asia/Shanghai pigeon-relay
#
# 当前目录里放 relay.json（App 的「接入 → 自建加密中继」生成，chmod 600）；离线队列写在同一目录的 pigeon-relay-data。
# 不想自己打镜像：docker run … -w /data node:22-alpine node pigeon-relay.mjs --config relay.json 效果一样（见 README.md）
FROM node:22-alpine
COPY dist/pigeon-relay.mjs /app/pigeon-relay.mjs
ENV PIGEON_RELAY_CONFIG=/data/relay.json
WORKDIR /data
VOLUME /data
USER node
EXPOSE 8080
CMD ["node", "/app/pigeon-relay.mjs"]
