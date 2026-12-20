"""Adapt pinned polygon rings to the workbench exact subdivision kernel."""
import base64
import json
import sys
import zlib

sys.path.insert(0, sys.argv[1])
from territorial_faces import chains, subdivision


class Rings:
    def __init__(self):
        self.lines = []

    def recipe(self, geometry):
        polygons = geometry['coordinates']
        if geometry['type'] == 'Polygon':
            polygons = [polygons]
        runs = []
        for part in polygons:
            for ring in part:
                if ring[0] != ring[-1]:
                    raise ValueError('Open boundary')
                runs.append([(len(self.lines), 0, len(ring)-1)])
                self.lines.append(list(map(tuple, ring)))
        return None, [runs]

    def line(self, index):
        return self.lines[index]


def encode(path):
    raw = json.dumps(path, separators=(',', ':'), default=str).encode()
    return base64.b64encode(zlib.compress(raw)).decode()


def compile_faces(rows):
    edges, masks = subdivision(Rings(), [r['geometry'] for r in rows])
    offset = 1000000000
    ids = {f: offset+f if mask else 0 for f, mask in masks.items()}
    owners, conflicts = [], []
    for face, mask in masks.items():
        history = []
        while mask:
            bit = mask & -mask
            row = rows[bit.bit_length()-1]
            history.append((row['from'], row['to'], row['owner']))
            mask ^= bit
        previous = None
        for start, end, owner in sorted(history):
            if previous and previous[1] >= start:
                conflicts.append([ids[face], previous, [start, end, owner]])
            previous = start, end, owner
            owners.append([ids[face], start, end, json.dumps([owner])])
    arcs = [[offset+i, ids[left], ids[right], encode(path)]
            for i, (path, left, right) in enumerate(chains(edges), 1)]
    return dict(owner=owners, arc=arcs, conflicts=conflicts)


json.dump(compile_faces(json.load(sys.stdin)), sys.stdout, separators=(',', ':'))
