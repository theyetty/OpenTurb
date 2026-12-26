"""How often each forecast gives a high Ellrod index at cruise height, over the past week.

Put the p95 value in SOURCES in module/OpenTurb.cpp. Usage: python tools/calibrate.py icon_eu gfs_global
Give at most two or three models at a time, a minute apart: each one uses about 180 of the 600 calls a minute allowed.
"""
import json,urllib.request,urllib.parse,math,sys,concurrent.futures as cf
P=[500,400,300,250,200,150]
V=[f'{v}_{l}hPa' for v in('temperature','wind_speed','wind_direction','geopotential_height') for l in P]
sets={'icon_d2':[(50,8.5),(48,11),(52,13),(47,8),(53,7),(45,10),(51,3),(49,17),(55,10),(46,5)],
'gfs_hrrr':[(40,-105),(33,-97),(41,-88),(35,-82),(45,-95),(38,-120),(30,-90),(47,-112),(42,-74),(36,-110)],
'icon_eu':[(50,8.5),(48,11),(52,13),(47,8),(60,10),(40,20),(38,-4),(56,-3),(43,25),(65,25)],
'ukmo_uk_deterministic_2km':[(51,-1),(53,-2),(55,-4),(57,-4),(52,0),(54,-7),(50.5,-4),(58,-6),(53,-6),(51.5,-3)],
'meteofrance_arome_france':[(48,2),(44,1),(46,5),(43,-4),(50,-2),(41,9),(39,-1),(52,5)],
'gem_hrdps_continental':[(50,-100),(45,-75),(52,-115),(55,-120),(48,-90),(60,-110),(46,-65),(53,-78)],
'jma_msm':[(35,139),(43,142),(33,130),(26,128),(37,127),(40,145),(30,135),(45,135)],
'gfs_global':[(50,8.5),(40,-150),(35,140),(-35,150),(0,20),(50,-30),(-45,-70),(60,100)],
'icon_global':[(50,8.5),(40,-150),(35,140),(-35,150),(0,20),(50,-30),(30,-60),(-45,-70),(20,80),(60,100)]}
def job(m):
    la,lo=[],[]
    for a,b in sets[m]:
        la+=[a,a,a+.5,a+.5]; lo+=[b,b+.5,b,b+.5]
    q=dict(latitude=','.join(map(str,la)),longitude=','.join(map(str,lo)),hourly=','.join(V),models=m,wind_speed_unit='ms',timezone='GMT',past_days=7,forecast_days=1)
    d=json.load(urllib.request.urlopen('https://api.open-meteo.com/v1/forecast?'+urllib.parse.urlencode(q,safe=',:'),timeout=40))
    out=[]
    for c in range(len(sets[m])):
        h=[x['hourly'] for x in d[4*c:4*c+4]]; lat=sets[m][c][0]
        dy=.5*math.pi/180*6371000; dx=dy*math.cos(math.radians(lat+.25))
        for t in range(0,len(h[0]['time']),2):
            L=[]
            for p in P:
                try:
                    pts=[]
                    for k in h:
                        s,f=k[f'wind_speed_{p}hPa'][t],math.radians(k[f'wind_direction_{p}hPa'][t]); pts.append((-s*math.sin(f),-s*math.cos(f),k[f'temperature_{p}hPa'][t]+273.15,k[f'geopotential_height_{p}hPa'][t]))
                    sw,se,nw,ne=pts; g=lambda i:sum(x[i] for x in pts)/4
                    ux=(se[0]+ne[0]-sw[0]-nw[0])/2/dx; vx=(se[1]+ne[1]-sw[1]-nw[1])/2/dx; uy=(nw[0]+ne[0]-sw[0]-se[0])/2/dy; vy=(nw[1]+ne[1]-sw[1]-se[1])/2/dy
                    L.append((p,g(0),g(1),g(2),g(3),math.hypot(ux-vy,vx+uy)))
                except TypeError: L.append(None)
            for a,b in zip(L,L[1:]):
                if not a or not b: continue
                dz=b[4]-a[4]; S=math.hypot(b[1]-a[1],b[2]-a[2])/dz; ta=a[3]*(1000/a[0])**.2857; tb=b[3]*(1000/b[0])**.2857
                N=max(1e-6,2*9.81/(ta+tb)*(tb-ta)/dz); R=N/max(1e-8,S*S)
                out.append((S*.5*(a[5]+b[5])/1e-7, 12*S*min(1,max(0,(2-R)/1.75)), S, .5*(a[5]+b[5]), R, b[0]))
    return m,out
q=lambda v,p:sorted(v)[min(len(v)-1,int(p*len(v)))]
wanted=sys.argv[1:] or sys.exit(__doc__+'\nModels: '+' '.join(sets))
with cf.ThreadPoolExecutor(1) as ex:
    for m,o in ex.map(job,wanted):
        print(f'{m:26} n={len(o)}')
        for name,i,f in(('ellrod e-7',0,'%.1f'),('breaking EDR',1,'%.3f'),('shear',2,'%.4f'),('deform e-5',3,'%.1f')):
            v=[x[i]*(1e5 if i==3 else 1) for x in o]; print('   %-13s'%name,' '.join(f'p{int(p*1000)/10}='+f%q(v,p) for p in(.5,.8,.9,.95,.98,.99,.998)))
