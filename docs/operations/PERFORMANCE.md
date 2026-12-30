# Measured limits

Measured on 2026-12-30 with invented data, on the author's server: the application kept to two CPUs, the client on the same machine. **They tell what that machine did, not what yours will do.** To repeat them: `node tests/release/load.mjs <image> users|sqlite|copy|recovery`.

## Ordinary people at the same time

Each one has 15 products, opens the calculator, the rates, the list and a product, and one request in four writes. Between requests they wait from half a second to two and a half.

| People | Requests a second | Median | 95 % under | 99 % under | Errors |
|---|---|---|---|---|---|
| 10 | 5 | 16 ms | 39 ms | 0.2 s | 0 |
| 50 | 25 | 18 ms | 0.1 s | 0.3 s | 0 |
| 200 | 91 | 0.2 s | 1.1 s | 3.4 s | 0 |
| 32 without any pause | 106 | 0.2 s | 0.9 s | 1 s | 0 |

Through nginx with TLS, 50 people get the same times. With 200, the median is 0.3 s, 95 % are under 1.8 s and the longest took 6.7 s. **On that machine, 50 people active in the same minute are comfortable, and with about 90 requests a second it is full.** The calculator works in the browser: only opening its page reaches the server.

## Database

| Case | Result |
|---|---|
| The same product, ten purchases at once, twenty times | One of each ten enters, the others are told that the product changed, and the quantity is right |
| 40 people writing without pause while 57 backups are made | 69 writes a second, no error, every backup verified. Median 0.5 s, and a few waited up to 11 s |

## Large copies

| Products | File | Download | See what it brings | Bring it | The longest that others waited |
|---|---|---|---|---|---|
| 500 | 0.4 MB | 0.04 s | 0.2 s | 0.3 s | 0.2 s |
| 5,000 | 3.8 MB | 0.2 s | 2.1 s | 2.3 s | 2.3 s |

## Interruptions

| Case | Result |
|---|---|
| Process killed three times while 20 people wrote | Every confirmed write was there, the database sound, ready again in 1 s |
| Process killed during an import of 1,500 products | None arrived |
| Disk full | The write is refused with an error, what was there can be read, and `/ready` answers 503 |
| Normal stop | Half a second |

Start with an empty database: 1 s. Replacing 1.0.2 with 1.1.0, with its migrations: 2 s, with few data.

Memory: 126 MB at the start, 440 MB with 200 people, 610 MB after the copy of 5,000 products. Give it 1 GB.

## What limits it

- **One process and one database.** Every request waits its turn, so a heavy one delays the others. More copies of the container on the same database are not supported.
- **The disk.** Each write waits until the disk confirms it. Here that is about 18 ms, so 50 to 90 writes a second. The same machine wrote about 250 a second with the data in memory. Version 1.0.2 gave the same figures.
- **Large copies.** While one person brings 5,000 products, others can wait about two seconds.
- **No limit of requests for ordinary visitors.** Put one in the proxy if the site is public.

## Not measured

Other machines and disks, a slow or distant network, several days of use, and more than 200 people at once.
