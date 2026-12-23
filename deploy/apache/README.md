# Apache on the realtime-server VM

`realtime.ternsecure.com.conf` is the Apache site for `https://realtime.ternsecure.com`. It terminates TLS and proxies `/socket.io`, `/v1`, `/.well-known/jwks.json`, `/api` and `/status` to the container on `127.0.0.1:3000`. Every other path returns 404: a new public route needs a rule here.

This file is the source of truth, but nothing installs it automatically: the deploy workflow doesn't touch Apache, and the file isn't in the Docker image. After a change is merged, apply it on the VM by hand.

Background: [VGT-143](https://lifesprintcare.atlassian.net/browse/VGT-143) and its [design page](https://lifesprintcare.atlassian.net/wiki/spaces/ICII/pages/21528582).

## Update the site

Copy the file to the VM, then on the VM:

```sh
sudo install -m 644 realtime.ternsecure.com.conf /etc/apache2/sites-available/
sudo apachectl configtest && sudo systemctl reload apache2
```

Always run `configtest` first, and `reload`, not `restart`: a reload keeps open sockets connected.

## First install (replaces the old config)

The old setup is a global `ternsecure-ws.conf` plus certbot's `000-default-le-ssl.conf`. It also proxied requests to the VM's IP over plain HTTP. That access is dropped on purpose.

Before, check that nothing still uses the IP, and note how certbot renews:

```sh
# Clients calling the app; look for internal 10.x addresses
sudo awk '$7 ~ /^\/(socket\.io|api)/ {print $1}' /var/log/apache2/access.log | sort | uniq -c | sort -rn | head -20

# "apache" is fine. "webroot" is not: the new site has no DocumentRoot, so sort that out first
sudo grep authenticator /etc/letsencrypt/renewal/realtime.ternsecure.com.conf
```

Then switch in one reload:

```sh
sudo install -m 644 realtime.ternsecure.com.conf /etc/apache2/sites-available/
sudo a2enmod proxy proxy_http headers ssl rewrite
sudo a2ensite realtime.ternsecure.com
sudo a2dissite 000-default-le-ssl   # same ServerName on :443; the first one loaded would win
sudo a2disconf ternsecure-ws        # the old global proxy rules
sudo apachectl configtest && sudo systemctl reload apache2
```

If `configtest` fails, nothing has been reloaded yet, but the new links are in place and would be used at the next reload or reboot. Fix the error or run the rollback right away.

Keep `000-default-le-ssl.conf` and `ternsecure-ws.conf` in `/etc/apache2` for the rollback. `000-default.conf` stays enabled.

## Verify

```sh
curl -s https://realtime.ternsecure.com/status                                 # {"status":"Server is running"}
curl -s 'https://realtime.ternsecure.com/socket.io/?EIO=4&transport=polling'   # starts with 0{"sid":
curl -si --http1.1 --max-time 3 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  'https://realtime.ternsecure.com/socket.io/?EIO=4&transport=websocket' | head -1   # HTTP/1.1 101 Switching Protocols
curl -s https://realtime.ternsecure.com/.well-known/jwks.json                  # {"keys":[...]}
curl -si -X POST https://realtime.ternsecure.com/v1/tokens | grep -E '^HTTP|error'   # 401, {"error":"Invalid app secret"}
curl -sI http://realtime.ternsecure.com/status | head -1                       # 301
sudo certbot renew --dry-run
sudo tail /var/log/apache2/realtime-error.log                                  # no proxy errors
```

Then connect a real client and leave it idle for more than two minutes. It should stay connected.

## Roll back the first install

```sh
sudo a2dissite realtime.ternsecure.com
sudo a2ensite 000-default-le-ssl
sudo a2enconf ternsecure-ws
sudo apachectl configtest && sudo systemctl reload apache2
```

## Certificate

Certbot on the VM owns the certificate and renews it. The site file only holds the paths. Never copy anything from `/etc/letsencrypt/live/` into the repo.
