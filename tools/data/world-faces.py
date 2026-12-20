"""Adapt pinned polygon rings to the workbench exact subdivision kernel."""
import base64
import json
import sys
import zlib
from datetime import date, timedelta

from collections import defaultdict
from fractions import Fraction
from functools import cmp_to_key, lru_cache
import numpy as np
import shapely as sh

def source_segments(contents):
    masks = defaultdict(int)
    for i, geometry in enumerate(contents):
        polygons = geometry['coordinates']
        if geometry['type'] == 'Polygon':
            polygons = [polygons]
        for part in polygons:
            for ring in part:
                if ring[0] != ring[-1]:
                    raise ValueError('Open boundary')
                points = list(map(tuple, ring))
                for a, b in zip(points, points[1:]):
                    if a != b:
                        masks[(a, b) if a < b else (b, a)] ^= 1 << i
    return {k: v for k, v in masks.items() if v}


def cross(a, b):
    return a[0]*b[1]-a[1]*b[0]


def minus(a, b):
    return a[0]-b[0], a[1]-b[1]


def rational(p):
    return tuple(map(Fraction, p))


def split_segments(masks):
    # GEOS supplies the broad phase only. Distinct intersections may
    # project to the same double; retain rational positions until display.
    lines = list(masks)
    tree = sh.STRtree(sh.linestrings(lines))
    def candidates():
        for start in range(0, len(lines), 8192):
            left, right = tree.query(tree.geometries[start:start+8192])
            left += start
            use = left < right
            yield from zip(left[use].tolist(), right[use].tolist())
    cuts = defaultdict(set)
    exact = lru_cache(65536)(rational)
    for i, j in candidates():
        a,b = lines[i]
        c,d = lines[j]
        if a == d or b == c:
            continue
        if a == c or b == d:
            p,q = (minus(b,a),minus(d,c))
            if abs(cross(p,q)) > 1e-14*(abs(p[0]*q[1])+abs(q[0]*p[1])):
                continue
        if b < c or d < a:
            continue
        a,b,c,d = map(exact, (a,b,c,d))
        u,v,w = minus(b,a),minus(d,c),minus(c,a)
        det = cross(u,v)
        if not det:
            if not cross(w,u):
                cuts[i].update(p for p in (c,d) if a<p<b)
                cuts[j].update(p for p in (a,b) if c<p<d)
            continue
        t,s = cross(w,v)/det, cross(w,u)/det
        if 0 <= t <= 1 and 0 <= s <= 1:
            p = a[0]+t*u[0], a[1]+t*u[1]
            if 0<t<1:
                cuts[i].add(p)
            if 0<s<1:
                cuts[j].add(p)
    result = defaultdict(int)
    for i, (a,b) in enumerate(lines):
        points = [a,*sorted(cuts.get(i,())),b]
        for p,q in zip(points,points[1:]):
            result[p,q] ^= masks[a,b]
    return {k:v for k,v in result.items() if v}


class Components:
    def __init__(self, n):
        self.root = list(range(n))

    def find(self, x):
        while x != self.root[x]:
            self.root[x] = self.root[self.root[x]]
            x = self.root[x]
        return x

    def join(self, a, b):
        self.root[self.find(a)] = self.find(b)


def angle(a, b):
    upper = lambda v: v[1]>0 or v[1]==0 and v[0]>0
    if upper(a) != upper(b):
        return -1 if upper(a) else 1
    value = cross(a,b)
    if not value:
        raise ValueError('Overlapping rays in subdivision')
    return -1 if value>0 else 1


def subdivision(contents):
    edges = split_segments(source_segments(contents))
    lines = list(edges)
    rays = defaultdict(list)
    sides = Components(2*len(lines)+1)
    islands = Components(len(lines))
    for i,(a,b) in enumerate(lines):
        rays[a].append(2*i)
        rays[b].append(2*i+1)
    def vector(p, k):
        return minus(rational(lines[k//2][1-k%2]), rational(p))
    for p, incident in rays.items():
        if len(incident)<2:
            raise ValueError('Dangling edge in subdivision')
        if len(incident)>2:
            incident.sort(key=cmp_to_key(lambda a,b:angle(vector(p,a),vector(p,b))))
        for i,k in enumerate(incident):
            prior=incident[i-1]
            sides.join(prior,k^1)
            islands.join(prior//2,k//2)
    # Connect disconnected rings (islands and holes) by tracing due west
    # just above their leftmost vertex. A slope tie would imply overlap.
    roots={}
    for p,incident in rays.items():
        key=islands.find(incident[0]//2)
        if key not in roots or p<roots[key]:
            roots[key]=p
    index=sh.STRtree(sh.linestrings(np.asarray(lines,dtype=float)))
    for p in roots.values():
        x,y=rational(p)
        incident=sorted(rays[p],key=cmp_to_key(lambda a,b:angle(vector(p,a),vector(p,b))))
        above=[k for k in incident if vector(p,k)[1]>=0]
        west=above[-1] if above else incident[-1]
        best=None
        other=2*len(lines)
        for i in index.query(sh.box(-181,float(y),float(x),float(y))).tolist():
            a,b=lines[i]
            if not min(a[1],b[1])<=y<max(a[1],b[1]):
                continue
            a,b=rational(a),rational(b)
            slope=(b[0]-a[0])/(b[1]-a[1])
            at=a[0]+(y-a[1])*slope
            if at<x and (best is None or (at,slope)>best):
                best=(at,slope)
                other=2*i+int(b[1]>a[1])
        sides.join(west,other)
    outside=sides.find(2*len(lines))
    ids={outside:0}
    dual=defaultdict(dict)
    result=[]
    for i,((a,b),mask) in enumerate(edges.items()):
        l,r=[ids.setdefault(sides.find(k),len(ids)) for k in (2*i,2*i+1)]
        if l==r or dual[l].get(r,mask)!=mask:
            raise ValueError('Inconsistent shared edge')
        dual[l][r]=dual[r][l]=mask
        result.append((a,b,l,r))
    coverage={0:0}
    todo=[0]
    while todo:
        face=todo.pop()
        for neighbor,mask in dual[face].items():
            value=coverage[face]^mask
            if neighbor not in coverage:
                coverage[neighbor]=value
                todo.append(neighbor)
            elif coverage[neighbor]!=value:
                raise ValueError('Conflicting face ownership')
    if len(coverage)!=len(ids) or len(ids)!=len(lines)-len(rays)+len(roots)+1:
        raise ValueError('Incomplete planar subdivision')
    return result, coverage

def chains(lines):
    # Join degree-two vertices once; no arc crosses a junction.
    adjacent=defaultdict(list)
    for i,(a,b,l,r) in enumerate(lines):
        adjacent[a].append(i)
        adjacent[b].append(i)
    used=set()
    for start, incident in sorted(adjacent.items(),key=lambda item:len(item[1])==2):
        for first in incident:
            if first in used:
                continue
            path=[start]
            i=first
            while i not in used:
                used.add(i)
                a,b,l,r=lines[i]
                if path[-1]==b:
                    a,b,l,r=b,a,r,l
                if i==first:
                    pair=l,r
                elif pair!=(l,r):
                    raise ValueError('Ownership changes inside arc')
                path.append(b)
                if len(adjacent[b])!=2:
                    break
                j,k=adjacent[b]
                i=j if k==i else k
            yield path,*pair


def encode(path):
    raw = json.dumps(path, separators=(',', ':'), default=str).encode()
    return base64.b64encode(zlib.compress(raw)).decode()


def intervals(history, parents):
    # Resolve the order only among entities explicitly covering this face.
    # An overseas dependency does not add itself to its parent's footprint.
    cuts = set()
    def cut(start, end):
        cuts.add(start)
        if end != '9999-12-31':
            cuts.add((date.fromisoformat(end) + timedelta(days=1)).isoformat())
    for start, end, owner in history:
        cut(start, end)
        for lo, hi, _ in parents[owner]:
            if lo <= end and start <= hi:
                cut(max(start, lo), min(end, hi))
    days = sorted(cuts)
    for i, day in enumerate(days):
        active = [o for a, b, o in history if a <= day <= b]
        if not active:
            continue
        end = '9999-12-31' if i+1 == len(days) else (
            date.fromisoformat(days[i+1]) - timedelta(days=1)).isoformat()
        links = [(o, p) for o in active for a, b, p in parents[o]
                 if a <= day <= b and p in active]
        roots = set(active) - {o for o, _ in links}
        chain = []
        while len(roots) == 1:
            owner = roots.pop()
            if owner in chain:
                break
            chain.append(owner)
            roots = {o for o, p in links if p == owner}
        valid = len(chain) == len(active) and len(links) == len(chain)-1
        yield day, end, chain if valid else None, active


def compile_faces(rows, geometries):
    parents = defaultdict(set)
    for row in rows:
        parents[row['owner']].update(map(tuple, row['parents']))
    edges, masks = subdivision(geometries)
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
        for start, end, chain, active in intervals(history, parents):
            if chain is None:
                conflicts.append([ids[face], start, end, active])
            else:
                owners.append([ids[face], start, end, json.dumps(chain)])
    arcs = [[offset+i, ids[left], ids[right], encode(path)]
            for i, (path, left, right) in enumerate(chains(edges), 1)]
    return dict(owner=owners, arc=arcs, conflicts=conflicts)


if __name__ == '__main__':
    rows = json.loads(sys.stdin.buffer.readline())
    def geometries():
        for row in rows:
            yield json.loads(sys.stdin.buffer.read(row['bytes']))
    json.dump(compile_faces(rows, geometries()), sys.stdout, separators=(',', ':'))
