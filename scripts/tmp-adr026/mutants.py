import re, subprocess, sys
B="apps/arena-engine/src/sim/battle.ts"; P="apps/arena-engine/src/protocol-server.ts"
R="packages/game-rules/index.ts"; M="apps/arena-engine/src/sim/modes.ts"
S="packages/protocol/schemas/command.schema.json"
E="apps/arena-engine/tests/announced-without-effect.test.ts"
D="apps/arena-engine/src/protocol-server-diagnostics.test.ts"
K="packages/protocol/sdk-docs-current.test.ts"; A="apps/api/src/services/battle-rules-stored-vision.test.ts"
CALL="          if (v.alive) this.rejectUtility(agent, cmd);\n"
EV='      agent.onEvent({ tick: this.tick, kind: "rejected_action", slot, reason: "utility_unavailable" });'
SIG="  private rejectUtility(agent: BotAgent, cmd: any): void {\n"
muts=[
 ("U1 utility vuelve a ignorarse",B,CALL,"",[E,D]),
 ("U2 aviso por pendingEvents (entra en stateHash)",B,EV,'      for (const [id, a] of this.agents) if (a === agent) this.emit({ kind: "rejected_action", slot, reason: "utility_unavailable" }, id);',[E]),
 ("U3 sin deduplicar ranuras",B,'      if (typeof u?.slot === "string") slots.add(u.slot);','      if (typeof u?.slot === "string") agent.onEvent({ tick: this.tick, kind: "rejected_action", slot: u.slot, reason: "utility_unavailable" });',[E]),
 ("U4 sin tope por orden",B,"      if (slots.size >= MAX_UTILITY_REJECTIONS_PER_COMMAND) break;\n","",[E]),
 ("U5 también a destruidos",B,CALL,CALL.replace("if (v.alive) ",""),[E]),
 ("U6 invalida la orden entera",B,CALL,CALL+"          if (cmd.utility) commands.delete(v.id);\n",[E,D]),
 ("U7 penaliza con timeout",B,CALL,CALL+"          if (cmd.utility) v.consecutiveTimeouts = 20;\n          if (cmd.utility) v.disqualified = true;\n",[E]),
 ("U8 consume RNG",B,EV,EV+'\n      this.rng.stream("combat").next();',[E]),
 ("U9 el esquema deja de admitir utility",S,'    "utility": {','    "utility_x": {',[D]),
 ("V1 WELCOME anuncia el ruleset",P,"sharedTeamVision: EFFECTIVE_SHARED_TEAM_VISION","sharedTeamVision: ruleset.sharedTeamVision",[E]),
 ("V2 loadRuleset no valida",R,"  if (problems.length > 0) throw new Error(`Ruleset ${id}","  if (false) throw new Error(`Ruleset ${id}",[E]),
 ("V3 se rechaza al crear la batalla (rompe replays)",M,"  errs.push(...respawnRearmPolicyProblems(ruleset));",'  errs.push(...respawnRearmPolicyProblems(ruleset));\n  if (ruleset.sharedTeamVision) errs.push("sharedTeamVision");',[E]),
 ("V4 sólo rechaza el booleano true",R,"r.sharedTeamVision === undefined || r.sharedTeamVision === false","r.sharedTeamVision !== true",[E]),
 ("V5 la copia guardada se rechaza al leerla","apps/api/src/services/battle-rules.ts",'typeof s.engineRuleset !== "object") {','typeof s.engineRuleset !== "object" || s.engineRuleset.sharedTeamVision) {',[A]),
 ("C1 esquema y tipos JS divergen",S,"RESERVADO: hoy no hay utilidades","RESERVADO, hoy no hay utilidades",[K]),
 ("C2 un ejemplo vuelve a anunciar true","packages/protocol/examples/valid/welcome-blind-mode.json",'"sharedTeamVision": false','"sharedTeamVision": true',[K]),
 ("C3 la guía vuelve a decir que se acepta","docs/user/bots/comandos.md","**hoy no hay utilidades**","**se acepta**",[K]),
 ("C4 falta el motivo en la guía","docs/user/bots/eventos.md","`utility_unavailable`","`otro`",[K]),
]
r=subprocess.run(['npx','vitest','run',E,D,K,A],capture_output=True)
print('BASE SIN MUTAR rc',r.returncode,flush=True)
bad=1 if r.returncode else 0
for name,f,a,b,tests in muts:
    src=open(f,encoding="utf8").read()
    if src.count(a)!=1: print("ANCLA?",name,src.count(a)); bad+=1; continue
    open(f,"w",encoding="utf8").write(src.replace(a,b))
    r=subprocess.run(["npx","vitest","run",*tests,"--maxWorkers=2","--testTimeout=20000"],capture_output=True,text=True)
    open(f,"w",encoding="utf8").write(src)
    o=re.sub(r'\x1b\[[0-9;]*m','',r.stdout+r.stderr)
    fails=sorted({l.strip()[:170] for l in o.splitlines() if l.strip().startswith("FAIL")})
    reason=next((l.strip()[:170] for l in o.splitlines() if "AssertionError" in l or "Error:" in l),"")
    ok=r.returncode!=0 and fails
    print("MUERTO" if ok else "VIVO/DUDOSO",name,"rc",r.returncode); [print("    ",l) for l in fails]; print("      >",reason,flush=True)
    bad+=0 if ok else 1
print("mutantes",len(muts),"problemas",bad); sys.exit(1 if bad else 0)
