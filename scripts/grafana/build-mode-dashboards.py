"""Generate the per-mode "vehicles by line / route" Grafana dashboards.

One dashboard per mode (MARTA rail and buses; CTA trains and buses; Metra),
all built on <prefix>_vehicles_by_route{feed, route, name}: vehicles on each
route or line in that mode's latest poll, with routes seen in the last hour but
absent now at 0. Like build-dashboard.py, this is the source of truth: edit
here, not in the Grafana UI.

    python3 scripts/grafana/build-mode-dashboards.py marta /tmp/modes
    python3 scripts/grafana/build-mode-dashboards.py cta /tmp/modes

writes one <uid>.json per mode into the directory; publish each the same way
as the health dashboard (see build-dashboard.py's header).
"""
import json
import os
import sys

DS = {"type": "prometheus", "uid": "grafanacloud-prom"}

MARTA_RAIL = {"Red": "#CE242B", "Gold": "#D4A723", "Blue": "#0075B2", "Green": "#009D4B",
              "Streetcar": "#8C8C8C"}
CTA_TRAIN = {"Red": "#C60C30", "Blue": "#00A1DE", "Brown": "#62361B", "Green": "#009B3A",
             "Orange": "#F9461C", "Purple": "#522398", "Pink": "#E27EA6", "Yellow": "#F9E300"}

AGENCIES = {
    "marta": {"prefix": "marta", "folder": "marta-bots", "tz": "America/New_York",
              "tag": "marta", "health": "marta-health", "modes": [
        {"feed": "rail", "uid": "marta-rail-lines",
         "title": "MARTA rail & streetcar — vehicles by line", "unit": "vehicles", "kind": "line", "colors": MARTA_RAIL},
        {"feed": "bus", "uid": "marta-bus-routes", "title": "MARTA buses — by route",
         "unit": "buses", "kind": "route", "many": True},
    ]},
    "cta": {"prefix": "cta", "folder": "cta-bots", "tz": "America/Chicago",
            "tag": "cta", "health": "cta-health", "modes": [
        {"feed": "train", "uid": "cta-train-lines", "title": "CTA trains — by line",
         "unit": "trains", "kind": "line", "colors": CTA_TRAIN, "cancellations": "train",
         "on_time": True},
        {"feed": "bus", "uid": "cta-bus-routes", "title": "CTA buses — by route",
         "unit": "buses", "kind": "route", "many": True, "cancellations": "bus"},
        {"feed": "metra", "uid": "metra-lines", "title": "Metra — trains by line",
         "unit": "trains", "kind": "line"},
    ]},
}


def steps(*pairs):
    return {"mode": "absolute", "steps": [{"color": c, "value": v} for c, v in pairs]}


def color_overrides(colors):
    return [{"matcher": {"id": "byName", "options": name},
             "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": c}}]}
            for name, c in (colors or {}).items()]


def build(agency, mode):
    P = agency["prefix"]
    sel = f'{P}_vehicles_by_route{{feed="{mode["feed"]}", name=~"$route"}}'
    cur = f"max by (name) ({sel})"
    unit, kind = mode["unit"], mode["kind"]
    many = mode.get("many", False)
    panels = []
    nid = iter(range(1, 100))
    y = 0

    def stat(x, w, title, expr, th, desc, unit_="none"):
        panels.append({
            "type": "stat", "id": next(nid), "title": title, "description": desc,
            "gridPos": {"x": x, "y": y, "w": w, "h": 4}, "datasource": DS,
            "targets": [{"refId": "A", "expr": expr, "instant": True}],
            "fieldConfig": {"defaults": {"unit": unit_, "decimals": 0, "thresholds": th,
                                         "color": {"mode": "thresholds"}}, "overrides": []},
            "options": {"colorMode": "background", "graphMode": "none", "textMode": "value",
                        "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
        })

    stat(0, 6, f"{unit.capitalize()} now", f"sum({sel})", steps(("blue", None)),
         f"{unit.capitalize()} in the latest poll across the selected {kind}s.")
    stat(6, 6, f"{kind.capitalize()}s with {unit}", f"count({sel} > 0) or vector(0)",
         steps(("blue", None)), f"Selected {kind}s with at least one vehicle in the latest poll.")
    stat(12, 6, f"{kind.capitalize()}s gone dark", f"count({sel} == 0) or vector(0)",
         steps(("green", None), ("orange", 1)),
         f"{kind.capitalize()}s that had {unit} in the last hour but none in the latest poll. "
         "Expected as service winds down for the night; during the day it's a line or route "
         "the feed stopped reporting.")
    stat(18, 6, f"Peak {unit} (range)", f"max_over_time(sum({sel})[$__range:1m])",
         steps(("blue", None)), f"Most {unit} seen at once in the selected range.")
    y += 4

    if many:
        # Too many routes for bars: a sortable table, then the history.
        panels.append({
            "type": "table", "id": next(nid), "title": f"{unit.capitalize()} per {kind}",
            "description": f"Now, plus the range's min, mean and max per {kind}. Sort by any column; "
                           f"a 0 under Now with a higher Max is a {kind} that went quiet.",
            "gridPos": {"x": 0, "y": y, "w": 24, "h": 14}, "datasource": DS,
            "targets": [
                {"refId": "A", "expr": cur, "instant": True, "format": "table"},
                {"refId": "B", "expr": f"max by (name) (min_over_time({sel}[$__range]))", "instant": True, "format": "table"},
                {"refId": "C", "expr": f"max by (name) (avg_over_time({sel}[$__range]))", "instant": True, "format": "table"},
                {"refId": "D", "expr": f"max by (name) (max_over_time({sel}[$__range]))", "instant": True, "format": "table"},
            ],
            "transformations": [
                {"id": "merge", "options": {}},
                {"id": "organize", "options": {
                    "excludeByName": {"Time": True},
                    "indexByName": {"name": 0, "Value #A": 1, "Value #B": 2, "Value #C": 3, "Value #D": 4},
                    "renameByName": {"name": kind.capitalize(), "Value #A": "Now", "Value #B": "Min",
                                     "Value #C": "Mean", "Value #D": "Max"}}},
                {"id": "sortBy", "options": {"sort": [{"field": "Now", "desc": True}]}},
            ],
            "fieldConfig": {"defaults": {"decimals": 0, "custom": {"align": "auto"}}, "overrides": [
                {"matcher": {"id": "byName", "options": "Mean"},
                 "properties": [{"id": "decimals", "value": 1}]},
                {"matcher": {"id": "byName", "options": "Now"}, "properties": [
                    {"id": "custom.cellOptions", "value": {"type": "color-background"}},
                    {"id": "thresholds", "value": steps(("orange", None), ("transparent", 1))}]},
            ]},
            "options": {"showHeader": True, "cellHeight": "sm",
                        "sortBy": [{"displayName": "Now", "desc": True}]},
        })
        y += 14
    else:
        panels.append({
            "type": "bargauge", "id": next(nid), "title": f"{unit.capitalize()} per {kind} now",
            "gridPos": {"x": 0, "y": y, "w": 24, "h": 8}, "datasource": DS,
            "targets": [{"refId": "A", "expr": f"sort_desc({cur})", "instant": True,
                         "legendFormat": "{{name}}"}],
            "fieldConfig": {"defaults": {"min": 0, "decimals": 0, "unit": "none",
                                         "color": {"mode": "fixed", "fixedColor": "blue"}},
                            "overrides": color_overrides(mode.get("colors"))},
            "options": {"orientation": "horizontal", "displayMode": "gradient",
                        "showUnfilled": True, "valueMode": "color", "namePlacement": "left",
                        "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
        })
        y += 8

    panels.append({
        "type": "timeseries", "id": next(nid), "title": f"{unit.capitalize()} per {kind} over time",
        "description": f"Latest-poll count per {kind}, sampled each minute by the metrics exporter. "
                       "The legend table is sortable.",
        "gridPos": {"x": 0, "y": y, "w": 24, "h": 14 if many else 12}, "datasource": DS,
        "targets": [{"refId": "A", "expr": cur, "legendFormat": "{{name}}"}],
        "fieldConfig": {"defaults": {"min": 0, "decimals": 0, "unit": "none",
                                     "custom": {"lineWidth": 2, "fillOpacity": 0,
                                                "showPoints": "never"}},
                        "overrides": color_overrides(mode.get("colors"))},
        "options": {"legend": {"displayMode": "table", "placement": "right",
                               "calcs": ["lastNotNull", "min", "mean", "max"],
                               "sortBy": "Last *", "sortDesc": True},
                    "tooltip": {"mode": "multi", "sort": "desc"}},
    })
    y += 14

    # CTA trip cancellations from GTFS-realtime (cta-insights docs/CTA_GTFS_RT.md).
    if mode.get("cancellations"):
        csel = f'{P}_cancellations_today{{kind="{mode["cancellations"]}", name=~"$route"}}'
        cdesc = (f"Confirmed {kind} trips CTA flagged CANCELED in its GTFS-realtime feed for today's "
                 "service day (seen in 2+ polls, not later seen running). Resets at the 3 AM rollover.")
        if many:
            panels.append({
                "type": "table", "id": next(nid), "title": f"Trips cancelled today per {kind}",
                "description": cdesc, "gridPos": {"x": 0, "y": y, "w": 8, "h": 12}, "datasource": DS,
                "targets": [{"refId": "A", "expr": f"max by (name) ({csel})", "instant": True,
                             "format": "table"}],
                "transformations": [
                    {"id": "organize", "options": {"excludeByName": {"Time": True},
                                                   "renameByName": {"name": kind.capitalize(), "Value": "Cancelled"}}},
                    {"id": "sortBy", "options": {"sort": [{"field": "Cancelled", "desc": True}]}},
                ],
                "fieldConfig": {"defaults": {"decimals": 0, "custom": {"align": "auto"}}, "overrides": []},
                "options": {"showHeader": True, "cellHeight": "sm",
                            "sortBy": [{"displayName": "Cancelled", "desc": True}]},
            })
        else:
            panels.append({
                "type": "bargauge", "id": next(nid), "title": f"Trips cancelled today per {kind}",
                "description": cdesc, "gridPos": {"x": 0, "y": y, "w": 8, "h": 12}, "datasource": DS,
                "targets": [{"refId": "A", "expr": f"sort_desc(max by (name) ({csel}))", "instant": True,
                             "legendFormat": "{{name}}"}],
                "fieldConfig": {"defaults": {"min": 0, "decimals": 0, "unit": "none",
                                             "color": {"mode": "fixed", "fixedColor": "red"}},
                                "overrides": color_overrides(mode.get("colors"))},
                "options": {"orientation": "horizontal", "displayMode": "gradient",
                            "showUnfilled": True, "valueMode": "color", "namePlacement": "left",
                            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
            })
        panels.append({
            "type": "timeseries", "id": next(nid), "title": f"Trips cancelled today per {kind} over time",
            "description": cdesc, "gridPos": {"x": 8, "y": y, "w": 16, "h": 12}, "datasource": DS,
            "targets": [{"refId": "A", "expr": f"{'topk(15, ' if many else '('}max by (name) ({csel}))",
                         "legendFormat": "{{name}}"}],
            "fieldConfig": {"defaults": {"min": 0, "decimals": 0, "unit": "none",
                                         "custom": {"lineWidth": 2, "fillOpacity": 0,
                                                    "showPoints": "never"}},
                            "overrides": color_overrides(mode.get("colors"))},
            "options": {"legend": {"displayMode": "table", "placement": "right",
                                   "calcs": ["lastNotNull", "max"], "sortBy": "Last *", "sortDesc": True},
                        "tooltip": {"mode": "multi", "sort": "desc"}},
        })
        y += 12

    # L on-time performance, record-only (cta-insights src/shared/trainDelays.js).
    if mode.get("on_time"):
        for x, title, metric, unit_, desc in [
            (0, "On-time share today", "train_on_time_share_today", "percentunit",
             "Share of today's finished trips that reached their last stop between 1 min early and "
             "5 min late, per CTA's trip-update forecast. Record-only; a trend, not a precise figure."),
            (12, "Running trains: median delay", "train_delay_running_median_minutes", "m",
             "Median minutes late (+) / early (-) of trains running now, at their next stop."),
        ]:
            panels.append({
                "type": "timeseries", "id": next(nid), "title": title, "description": desc,
                "gridPos": {"x": x, "y": y, "w": 12, "h": 10}, "datasource": DS,
                "targets": [{"refId": "A", "expr": f'max by (name) ({P}_{metric}{{name=~"$route"}})',
                             "legendFormat": "{{name}}"}],
                "fieldConfig": {"defaults": {"unit": unit_, "decimals": 1,
                                             **({"min": 0, "max": 1} if unit_ == "percentunit" else {}),
                                             "custom": {"lineWidth": 2, "fillOpacity": 0,
                                                        "showPoints": "never"}},
                                "overrides": color_overrides(mode.get("colors"))},
                "options": {"legend": {"displayMode": "table", "placement": "bottom",
                                       "calcs": ["lastNotNull", "mean"]},
                            "tooltip": {"mode": "multi", "sort": "desc"}},
            })
        y += 10

    return {
        "uid": mode["uid"], "title": mode["title"],
        "tags": [agency["tag"], "vehicles"], "timezone": agency["tz"], "refresh": "1m",
        "time": {"from": "now-24h", "to": "now"}, "schemaVersion": 39, "editable": True,
        "description": f"{unit.capitalize()} per {kind} from {P}_vehicles_by_route. Generated by "
                       "scripts/grafana/build-mode-dashboards.py in atlanta-transit-insights; "
                       "edit there, not in the UI.",
        "links": [{"type": "dashboards", "tags": [agency["tag"]], "asDropdown": True,
                   "title": "Dashboards", "includeVars": False, "keepTime": True}],
        "templating": {"list": [{
            "name": "route", "label": kind.capitalize(), "type": "query", "datasource": DS,
            "query": {"query": f'label_values({P}_vehicles_by_route{{feed="{mode["feed"]}"}}, name)',
                      "refId": "route"},
            "definition": f'label_values({P}_vehicles_by_route{{feed="{mode["feed"]}"}}, name)',
            "refresh": 2, "multi": True, "includeAll": True, "allValue": ".*",
            "current": {"selected": True, "text": ["All"], "value": ["$__all"]}, "sort": 3,
        }]},
        "panels": panels,
    }


if __name__ == "__main__":
    agency = AGENCIES[sys.argv[1]]
    out_dir = sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    for mode in agency["modes"]:
        dash = build(agency, mode)
        path = os.path.join(out_dir, f"{mode['uid']}.json")
        with open(path, "w") as f:
            json.dump({"dashboard": dash, "folderUid": agency["folder"], "overwrite": True,
                       "message": "Generated per-mode vehicles dashboard"}, f, indent=1)
        print(path)
