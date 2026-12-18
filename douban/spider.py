# coding=utf-8
"""豆瓣分类单站：读静态 bundle.json，站内 10 个分类页签。"""
import json
import sys
sys.path.append("..")
from base.spider import Spider as BaseSpider

BUNDLE_URL = "https://gcore.jsdelivr.net/gh/victorix1991/feeds-pub@main/douban/bundle.json"
CLASSES = [
    ("hot_movie", "热门电影"), ("hot_tv", "热门剧集"), ("showing", "正在热映"),
    ("tv_cn", "国产剧"), ("tv_us", "美剧"), ("tv_kr", "韩剧"), ("tv_jp", "日剧"),
    ("variety", "综艺"), ("anime", "动画"), ("top250", "豆瓣Top250"),
]

class Spider(BaseSpider):
    def getName(self):
        return "豆瓣分类"

    def init(self, extend=""):
        self._bundle = None

    def _load(self):
        if self._bundle is None:
            rsp = self.fetch(BUNDLE_URL)
            self._bundle = json.loads(rsp.text)
        return self._bundle

    def homeContent(self, filter):
        return {"class": [{"type_id": t, "type_name": n} for t, n in CLASSES], "filters": {}}

    def homeVideoContent(self):
        return {"list": self._load().get("home", {}).get("list", [])}

    def categoryContent(self, tid, pg, filter, extend):
        page = self._load().get("c", {}).get(f"{tid}_{pg}") or {}
        items = page.get("list", [])
        return {"page": int(pg), "pagecount": page.get("pagecount", int(pg)),
                "limit": len(items), "total": page.get("total", len(items)), "list": items}

    def detailContent(self, ids):
        return {"list": []}
