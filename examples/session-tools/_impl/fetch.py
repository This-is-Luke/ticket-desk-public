#!/usr/bin/env python3
"""fetch: download one file from an approved site into this project's folder.

  fetch get URL DEST        save URL to DEST (a path inside the project; never overwrites)
  fetch hosts               the sites the owner has approved for this project

Only https, only GET, only the approved sites (redirects are held to the same list), and a
size limit. Every download is written to the owner's log. A site that is not on the list is
the owner's decision: say which site and why in your report, and stop there.
"""
import argparse, datetime, hashlib, json, os, re, sys, urllib.error, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import SLUG, fail, project

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOSTS_FILE = os.path.join(HERE, 'fetch-hosts.json')
LOG = os.path.join(HERE, 'fetch.log')
HOST = re.compile(r'^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$')
REFUSED_PARTS = {'.git', '.claude'}


def settings(slug):
    with open(HOSTS_FILE) as handle:
        entry = json.load(handle).get(slug) or {}
    hosts = [h.lower() for h in entry.get('hosts', []) if isinstance(h, str) and HOST.match(h.lower())]
    return hosts, int(entry.get('maxMegabytes', 500))


def check(url, hosts):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'https' or parts.username or parts.password or parts.port not in (None, 443):
        fail('only plain https addresses are fetched')
    if (parts.hostname or '').lower() not in hosts:
        fail(f'{parts.hostname} is not an approved site for this project (see "fetch hosts")')
    return url


class Held(urllib.request.HTTPRedirectHandler):
    """A redirect is followed only to another approved site."""
    def __init__(self, hosts):
        self.hosts = hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check(newurl, self.hosts)
        return urllib.request.Request(newurl, headers={'User-Agent': 'desk-fetch/1'}, method='GET')


def destination(repo, dest):
    repo = os.path.realpath(repo)
    target = os.path.realpath(os.path.join(repo, dest))
    if os.path.commonpath([repo, target]) != repo or target == repo:
        fail('DEST must be a file inside the project folder')
    parts = os.path.relpath(target, repo).split(os.sep)
    if REFUSED_PARTS & set(parts) or parts[-1] == 'CLAUDE.md':
        fail('that is not a place a download may be written')
    if os.path.exists(target):
        fail('DEST already exists; choose another name or remove it first')
    return target


def main():
    slug = sys.argv[1] if len(sys.argv) > 1 else ''
    if not SLUG.match(slug):
        fail('this tool is started by its wrapper, which names the project')
    entry = project(slug)
    parser = argparse.ArgumentParser(prog='fetch', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('hosts')
    get = sub.add_parser('get'); get.add_argument('url'); get.add_argument('dest')
    args = parser.parse_args(sys.argv[2:])
    hosts, limit_mb = settings(slug)

    if args.command == 'hosts':
        print('\n'.join(hosts) or '(none approved yet)')
        print(f'size limit per file: {limit_mb} MB')
        return

    check(args.url, hosts)
    target = destination(entry['repoDir'], args.dest)
    limit = limit_mb * 1024 * 1024
    opener = urllib.request.build_opener(Held(hosts))
    partial = target + '.part'
    digest, size = hashlib.sha256(), 0
    os.makedirs(os.path.dirname(target), exist_ok=True)
    try:
        request = urllib.request.Request(args.url, headers={'User-Agent': 'desk-fetch/1'}, method='GET')
        with opener.open(request, timeout=60) as response, open(partial, 'wb') as out:
            final = response.geturl()
            while True:
                block = response.read(1 << 20)
                if not block:
                    break
                size += len(block)
                if size > limit:
                    raise OverflowError
                digest.update(block)
                out.write(block)
        os.replace(partial, target)
    except OverflowError:
        os.path.exists(partial) and os.remove(partial)
        fail(f'the file is larger than the {limit_mb} MB limit; nothing was kept', 1)
    except urllib.error.HTTPError as error:
        os.path.exists(partial) and os.remove(partial)
        fail(f'the site answered {error.code}', 1)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        os.path.exists(partial) and os.remove(partial)
        fail(f'download failed: {error}', 1)
    except BaseException:
        os.path.exists(partial) and os.remove(partial)
        raise
    with open(LOG, 'a') as log:
        log.write(json.dumps({'at': datetime.datetime.now().isoformat(timespec='seconds'), 'project': slug, 'url': args.url, 'final': final, 'dest': target, 'bytes': size, 'sha256': digest.hexdigest()}) + '\n')
    print(f'saved {os.path.relpath(target, os.path.realpath(entry["repoDir"]))}  {size} bytes  sha256 {digest.hexdigest()}')


if __name__ == '__main__':
    main()
