#!/usr/bin/env python3
"""Scan every known Greenhouse board (~5,600 companies) in about a minute and print roles that fit the
job-hunt rules: entry-level titles in Gulf/Asia/Europe hubs or remote-open (India/APAC/EMEA/worldwide).

No tokens, no Ember: Greenhouse's public API (boards-api.greenhouse.io) is reachable from cloud sessions.

  python3 scripts/greenhouse_scan.py [--days 21] [--out candidates.jsonl] [--seen seen.txt]

--seen: optional file of posting URLs already handled (one per line); those are skipped.
Output lines: {"tier","title","company","location","url","updated"}; tiers A_gulf_asia, A_remote_open,
B_europe_other, C_remote_unspecified (check the JD for country locks).
"""
import argparse, concurrent.futures as cf, datetime as dt, json, os, re, ssl, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SLUGS = os.path.join(HERE, "..", "data", "catalog", "greenhouse-all.json")

GULF_ASIA = re.compile(r"singapore|dubai|abu dhabi|united arab emirates|\buae\b|riyadh|saudi|jeddah|doha|qatar|bahrain|manama|kuala lumpur|malaysia|hong kong|bangkok|thailand|jakarta|indonesia|manila|philippines|ho chi minh|vietnam", re.I)
OPEN_REMOTE = re.compile(r"india|apac|asia|anywhere|worldwide|world wide|global|emea", re.I)
EUROPE_OTHER = re.compile(r"london|united kingdom|\buk\b|dublin|ireland|amsterdam|netherlands|berlin|munich|germany|paris|france|stockholm|sweden|copenhagen|denmark|lisbon|portugal|barcelona|madrid|spain|tallinn|estonia|warsaw|poland|prague|vienna|zurich|brussels|luxembourg|oslo|helsinki|tokyo|seoul|sydney|melbourne|auckland|toronto|vancouver", re.I)
LOCKED = re.compile(r"u\.s\.|\bus\b|usa|united states|canada|latam|americas|h/f|\bstage\b|stagiaire|working student|werkstudent|alternance|volunteer|voice actor|dialect|speaking|native|fluent in", re.I)
TITLE = re.compile(r"analyst|associate|coordinator|implementation|onboarding|operations|\bops\b|consultant|specialist|graduate|trainee|project|programme|program|strategy|chief of staff|founder|generalist|executive assistant|data|deployment|solutions|customer success|enablement|reporting|finance|fp&a|treasury|payments|risk|compliance|research|ai trainer|rotational", re.I)
TOO_SENIOR_OR_OFF = re.compile(r"senior|\bsr\b|sr\.|lead|principal|staff|head|director|manager|\bvp\b|vice president|chief(?! of staff)|engineer|developer|scientist|architect|account executive|sales|business development|\bbdr\b|\bsdr\b|recruit|nurse|physician|driver|technician|intern\b|internship|counsel|attorney|lawyer|designer|\bii\b|\biii\b|\b[23]\b|expert|tutor|teacher|mechanic|warehouse|retail|store|cashier|clinical|medical|therapist|pharmac|bilingual", re.I)


def opener():
    ctx = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or (os.path.expanduser("~/.ccr/ca-bundle.crt") if os.path.exists(os.path.expanduser("~/.ccr/ca-bundle.crt")) else None))
    return urllib.request.build_opener(urllib.request.ProxyHandler(), urllib.request.HTTPSHandler(context=ctx))


OPEN = opener()


def board(slug):
    try:
        with OPEN.open(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs", timeout=25) as r:
            return slug, json.load(r).get("jobs", [])
    except Exception:
        return slug, None


def tier(title, loc):
    if LOCKED.search(title) or LOCKED.search(loc):
        return None
    if GULF_ASIA.search(loc):
        return "A_gulf_asia"
    if OPEN_REMOTE.search(loc) and re.search("remote|anywhere|world", loc + " " + title, re.I):
        return "A_remote_open"
    if EUROPE_OTHER.search(loc):
        return "B_europe_other"
    if re.fullmatch(r"\s*remote\s*", loc, re.I):
        return "C_remote_unspecified"
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=21, help="only postings updated in the last N days")
    ap.add_argument("--out", default="-")
    ap.add_argument("--seen", default=None)
    a = ap.parse_args()
    slugs = json.load(open(SLUGS))["slugs"]
    seen = set(x.strip() for x in open(a.seen)) if a.seen else set()
    cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=a.days)).isoformat()[:10]
    out = sys.stdout if a.out == "-" else open(a.out, "w")
    read = failed = kept = 0
    with cf.ThreadPoolExecutor(24) as ex:
        for slug, jobs in ex.map(board, slugs):
            if jobs is None:
                failed += 1
                continue
            read += 1
            for j in jobs:
                title, loc, url = j.get("title", ""), (j.get("location") or {}).get("name", "") or "", j.get("absolute_url", "")
                upd = (j.get("updated_at") or j.get("first_published") or "")[:10]
                if not url or url in seen or upd < cutoff or not TITLE.search(title) or TOO_SENIOR_OR_OFF.search(title):
                    continue
                t = tier(title, loc)
                if not t:
                    continue
                kept += 1
                out.write(json.dumps({"tier": t, "title": title, "company": j.get("company_name") or slug, "location": loc, "url": url, "updated": upd}) + "\n")
    print(f"greenhouse_scan: {read} boards read, {failed} unreadable, {kept} candidates", file=sys.stderr)


if __name__ == "__main__":
    main()
