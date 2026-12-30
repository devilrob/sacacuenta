# Administration panel

`/admin` is for the owner of the installation: one user, set on the server. Without `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` it does not exist (404). Merchants have no access to it, and it cannot show their products, prices, purchases or notes.

| Screen | What it is for |
|---|---|
| Resumen | What needs attention, and the last changes |
| Tasas | Set, change or remove a manual rate |
| elTOQUE | State, connection test, update now, and which currencies are shown |
| Métricas | Totals of usage |
| Seguridad | Open sessions, failed sign-ins and the log |
| Sistema | Version, database, free space, last backup and limits |

## Signing in

1. **Password.** `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` ([RUNBOOK.md](RUNBOOK.md), section 1.4).
2. **Second step.** A six-digit code from an authenticator application.

| Installation | Setting | Second step |
|---|---|---|
| The Internet reaches it | `ADMIN_ACCESS` empty or `public` | Required. Without it nobody can sign in |
| Private network | `ADMIN_ACCESS=private` | Optional, recommended |

The application cannot know whether the Internet reaches it, so it asks for the second step unless you say `private`. Do not say it on a public server.

If the second step is required and missing, or its secret cannot be read, the sign-in page says so, the log has one line about it at start, and the rest of the site works.

### Turn on the second step

```sh
umask 077
head -c 20 /dev/urandom | base32 > /etc/sacacuenta/secrets/admin-totp.key     # 32 capital letters and digits
chown 10001:10001 /etc/sacacuenta/secrets/admin-totp.key                      # the user of the container
```

1. Mount that directory read-only and set `ADMIN_TOTP_SECRET_FILE=/run/sacacuenta/admin-totp.key` (RUNBOOK.md, section 1.5). `ADMIN_TOTP_SECRET` with the value itself also works; setting both is refused.
2. In the authenticator application choose "enter a key by hand", with any name, that key, and "time-based".
3. Start the application again and sign in.

**Try it with your own phone before you depend on it:**

1. Sign in with the code the application shows. The panel must open.
2. Sign out, and try the same code again at once. It must be refused.
3. Wait for the next code. It must enter.
4. Sign in with the right password and a wrong code. The message must not say which one was wrong.
5. Start the container again. The panel must ask you to sign in.
6. Turn on airplane mode and look at the code: it must still change every 30 seconds, because the phone needs no network for it.

If no code enters, compare the clocks: `date -u` on the server against the time of the phone. If you prefer a QR code, make it on the server itself (`qrencode -t ansiutf8 "otpauth://totp/SacaCuenta?secret=$(cat /etc/sacacuenta/secrets/admin-totp.key)"`). Never on a web page: that would give the secret away. Keep a copy of the secret where you keep your passwords.

The clocks of the server and the phone must be right: a code is accepted for about a minute and a half. Each code works once. After a restart, the codes of the last minute do not work: if yours is refused, wait for the next one.

### If you lose the phone or the password

There is no way round it in the application. On the server, put a new secret in the file, or a new `ADMIN_PASSWORD_HASH` and restart. On a private installation you can also remove the secret.

### Sessions

A session ends after 15 minutes without use, after 4 hours, when you sign out, and **every time the application starts**. Changing the user, the password or the second step ends all of them, and restoring a backup brings none back. "Cerrar las otras sesiones" leaves only yours.

### HTTP and HTTPS

A public installation must use HTTPS ([PROXY_TLS.md](PROXY_TLS.md)). In a private one the panel also works over HTTP, but others in that network could read the password and use the session. Use HTTPS or a VPN if you do not trust everyone in it.

## Rates

- **Siempre** covers the automatic rate. **Solo como respaldo** is used when the automatic one is missing or fails.
- The end date is in Havana time. Without one, the rate is valid until you remove it.
- Before removing one, the panel says which rate the site will use.

## elTOQUE's key

It is only on the server ([RUNBOOK.md](RUNBOOK.md)). The panel says whether there is one and whether it works, and never shows it. It is not in the database, so it is not in the backups either.

## Usage figures

They are totals. A browser counts when it opened "Mis productos", even if it saved none. One that only used the calculator or looked at the rates does not count. With fewer than five in 30 days, no figure is shown, because a total would describe one person. A browser is not a person.

## Backups

The panel does not make or restore backups. It shows the result that `scripts/backup.sh` left:

| It says | Meaning |
|---|---|
| Copia comprobada | The last run ended well, less than 48 hours ago |
| Copia atrasada | The last verified one is 48 hours old or more |
| La última copia falló | The last run failed. It also says when the last good one was |
| Sin datos de copias | No run has left its result. It does not mean that there are no backups |

It cannot know whether you copied the file elsewhere or whether it can be restored: rehearse that ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).

If the database itself cannot be read, the panel cannot open either. Watch `/ready` from outside ([MONITORING.md](MONITORING.md)).

## Going back to an earlier version

The panel adds no migration. An image from before it starts on the same data; it ignores the new settings and asks only for the password.
