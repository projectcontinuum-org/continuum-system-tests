import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVALUATION_THREADS,
  KOTLIN_SCRIPT_NODE_MODEL,
  SHARED_VARIABLE,
  ONE_LONG_CALL_CONDITION,
  SLOW_CONDITION,
  THREAD_HOLDING_CONDITION,
  beforeTwoIterationsLoop,
  carriedOverridesOutsideLoop,
  cheapLimitLoop,
  conditionVariableNames,
  defaultVariable,
  defaultVariablePrefix,
  emptyLoops,
  failingNodeWithoutLoop,
  laterMemberWinsLoop,
  memberFailsInIteration2Loop,
  nonBooleanInIteration2Loop,
  oneLongCallCondition,
  oneLongCallLoop,
  setSharedScript,
  seedVariableLoop,
  selfStarvingLoops,
  serialLoops,
  slowConditionLoop,
  threeIterationLoop,
  twoMemberLoop,
  unconnectedMemberLoop,
  varRef,
  varSet,
} from '../lib/loopscenarios.js';

const templates = {
  CreateTableNodeModel: { nodeModel: 'org.x.CreateTableNodeModel', properties: { jsonArrayString: '[]' } },
  AnomalyDetectorZScoreNodeModel: { nodeModel: 'org.x.AnomalyDetectorZScoreNodeModel', properties: { valueCol: 'value' } },
  ConditionalSplitterNodeModel: { nodeModel: 'org.x.ConditionalSplitterNodeModel', properties: { column: 'value' } },
  KotlinScriptNodeModel: { nodeModel: KOTLIN_SCRIPT_NODE_MODEL, properties: { script: 'x' } },
};
const base = { runId: 'r', tenant: 't', label: 'l', templates, registeredLoop: undefined };
const byId = (wf) => Object.fromEntries(wf.nodes.map((n) => [n.id, n]));

test('defaultVariablePrefix follows the worker rule: camelCase type without Model, then the sanitized node id', () => {
  assert.equal(defaultVariablePrefix('org.x.AnomalyDetectorZScoreNodeModel', 'score'), 'anomalyDetectorZScoreNode_score');
  assert.equal(defaultVariablePrefix('org.x.RestNodeModel', '3'), 'restNode_3');
  assert.equal(defaultVariablePrefix('org.x.KNIMEWorkflowExecutorNodeModel', 'k'), 'knimeWorkflowExecutorNode_k');
  assert.equal(defaultVariablePrefix('org.x.RDKit2SVGNodeModel', 'a'), 'rdKit2SVGNode_a');
  assert.equal(defaultVariablePrefix('org.x.Outer$InnerNodeModel', 'a'), 'innerNode_a');
  assert.equal(defaultVariablePrefix('org.x.Model', 'a'), 'model_a');
  assert.equal(defaultVariablePrefix('org.x.CreateTableNodeModel', 'src-x'), 'createTableNode_src_x');
  // A node id that follows ^[A-Za-z0-9_]{1,64}$ is never changed by the prefix rule.
  assert.equal(defaultVariablePrefix('org.x.CreateTableNodeModel', 'src_x'), 'createTableNode_src_x');
  assert.equal(defaultVariable('org.x.CreateTableNodeModel', 'src_x', 'startTimestamp'), 'createTableNode_src_x.startTimestamp');
});

test('varRef and varSet build the CEL forms, and conditionVariableNames reads both back', () => {
  assert.equal(varRef('a.b'), 'vars["a.b"]');
  assert.equal(varSet('a.b'), '"a.b" in vars');
  assert.deepEqual(conditionVariableNames(`${varSet('x')} && ${varRef('y')} > ${varRef('x')}`).sort(), ['x', 'y']);
  assert.deepEqual(conditionVariableNames(SLOW_CONDITION), []);
});

test('the three-iteration loop: two once gates inside L, an observer loop after it that reads m1, m2 and score', () => {
  const wf = threeIterationLoop(base);
  const n = byId(wf);
  assert.equal(n.L.type, 'Loop');
  assert.deepEqual(['score', 'I1', 'I2'].map((id) => n[id].parentId), ['L', 'L', 'L']);
  assert.equal(n.m1.parentId, 'I1');
  assert.equal(n.m2.parentId, 'I2');
  assert.equal(n.obs.parentId, 'V');
  assert.equal(n.after.parentId, undefined);
  assert.equal(n.I1.data.properties.check, 'before');
  assert.ok(n.I2.data.properties.condition.indexOf('"anomalyDetectorZScoreNode_m1.startTimestamp" in vars') === 0);
  assert.deepEqual(conditionVariableNames(n.L.data.properties.condition).sort(), [
    'anomalyDetectorZScoreNode_m1.startTimestamp', 'anomalyDetectorZScoreNode_m2.startTimestamp', 'anomalyDetectorZScoreNode_score.endTimestamp',
  ]);
  assert.deepEqual(conditionVariableNames(n.V.data.properties.condition).sort(), [
    'anomalyDetectorZScoreNode_m1.startTimestamp', 'anomalyDetectorZScoreNode_m2.startTimestamp', 'anomalyDetectorZScoreNode_score.startTimestamp',
  ]);
  assert.ok(wf.edges.every((e) => !['L', 'I1', 'I2', 'V'].includes(e.source) && !['L', 'I1', 'I2', 'V'].includes(e.target)));
  assert.ok(wf.edges.some((e) => e.source === 'score' && e.target === 'after'));
});

test('the iteration-2 scenarios put the changing part in a gate behind m1', () => {
  const before = byId(beforeTwoIterationsLoop(base));
  assert.equal(before.L.data.properties.check, 'before');
  const fails = byId(memberFailsInIteration2Loop(base));
  assert.equal(fails.bad.parentId, 'I2');
  assert.equal(fails.bad.data.properties.jsonArrayString, 'not a json array');
  assert.equal(fails.I2.data.properties.condition, '"anomalyDetectorZScoreNode_m1.startTimestamp" in vars');
  const nonBoolean = byId(nonBooleanInIteration2Loop(base, 'treat-as-false'));
  assert.equal(nonBoolean.L.data.properties.onNonBooleanResult, 'treat-as-false');
  assert.ok(nonBoolean.L.data.properties.condition.endsWith('? true : vars["anomalyDetectorZScoreNode_score.executionStatus"]'));
});

test('the override and clash scenarios use two Kotlin Script nodes that set the same variable to different values', () => {
  const override = byId(carriedOverridesOutsideLoop(base));
  assert.equal(override.out.parentId, undefined);
  assert.equal(override.inner.parentId, 'L');
  assert.equal(override.out.data.nodeModel, KOTLIN_SCRIPT_NODE_MODEL);
  assert.equal(override.out.data.properties.script, setSharedScript('outside'));
  assert.equal(override.inner.data.properties.script, setSharedScript('member'));
  assert.equal(override.J.data.properties.condition, `vars["${SHARED_VARIABLE}"] == "member"`);
  assert.equal(setSharedScript('member'), 'flow.set("sharedName", "member"); "ok"');
  const clashModel = laterMemberWinsLoop(base);
  const clash = byId(clashModel);
  assert.deepEqual(clashModel.edges.map((e) => `${e.source}>${e.target}`), ['seed>first', 'first>mid', 'mid>second']);
  assert.equal(clash.first.data.properties.script, setSharedScript('first'));
  assert.equal(clash.second.data.properties.script, setSharedScript('second'));
  assert.equal(clash.L.data.properties.condition, `vars["${SHARED_VARIABLE}"] == "first"`);
});

test('every scenario uses node ids that follow the node id rule ^[A-Za-z0-9_]{1,64}$', () => {
  const rule = /^[A-Za-z0-9_]{1,64}$/;
  const builders = [threeIterationLoop, beforeTwoIterationsLoop, memberFailsInIteration2Loop, (b) => nonBooleanInIteration2Loop(b, 'fail'),
    carriedOverridesOutsideLoop, laterMemberWinsLoop, emptyLoops, unconnectedMemberLoop, slowConditionLoop, oneLongCallLoop, cheapLimitLoop,
    seedVariableLoop, selfStarvingLoops, failingNodeWithoutLoop, twoMemberLoop, serialLoops];
  for (const build of builders) {
    const wf = build(base);
    for (const node of wf.nodes) {
      assert.match(node.id, rule, `${build.name}: node ${node.id}`);
    }
    for (const e of wf.edges) {
      assert.match(e.source, rule);
      assert.match(e.target, rule);
    }
  }
});

test('the two-member loop: two members in a row inside L, a node and a second node after L, and a branch that skips L', () => {
  const wf = twoMemberLoop(base);
  const n = byId(wf);
  assert.deepEqual(wf.nodes.map((node) => node.id), ['seed', 'L', 'score', 'second', 'after', 'below', 'side']);
  assert.equal(n.L.type, 'Loop');
  assert.deepEqual(['score', 'second'].map((id) => n[id].parentId), ['L', 'L']);
  assert.deepEqual(['seed', 'after', 'below', 'side'].map((id) => n[id].parentId), [undefined, undefined, undefined, undefined]);
  // the last member feeds the node after the loop, which feeds the node below it; the branch comes straight from seed
  assert.deepEqual(wf.edges.map((e) => `${e.source}>${e.target}`), ['seed>score', 'score>second', 'second>after', 'after>below', 'seed>side']);
  assert.ok(wf.edges.every((e) => e.sourceHandle === 'data' && e.targetHandle === 'data' && e.source !== 'L' && e.target !== 'L'));
  // one iteration that ends at the limit with a warning (so the run FINISHES), judged by the entry member
  assert.equal(n.L.data.properties.maxIterations, 1);
  assert.equal(n.L.data.properties.onLimit, 'stop-with-warning');
  assert.equal(n.L.data.properties.condition, 'vars["anomalyDetectorZScoreNode_score.executionStatus"] == "SUCCESS"');
  assert.equal(byId(twoMemberLoop(base, 4)).L.data.properties.maxIterations, 4);
  // it shares the nodes of the one-member loop (seed, score, after) with the same parents, so their ids mean the same
  const cheap = byId(cheapLimitLoop(base, 1));
  for (const id of ['seed', 'L', 'score', 'after']) {
    assert.equal(n[id].parentId, cheap[id].parentId, `parent of ${id}`);
  }
});

test('the serial loops: the member of the second loop reads the member of the first, each loop judges its own entry member', () => {
  const wf = serialLoops(base);
  const n = byId(wf);
  assert.deepEqual(wf.nodes.map((node) => node.id), ['seed', 'L1', 'a1', 'L2', 'b1', 'after']);
  assert.deepEqual(['L1', 'L2'].map((id) => n[id].type), ['Loop', 'Loop']);
  assert.deepEqual(['a1', 'b1', 'after', 'seed'].map((id) => n[id].parentId), ['L1', 'L2', undefined, undefined]);
  assert.deepEqual(wf.edges.map((e) => `${e.source}>${e.target}`), ['seed>a1', 'a1>b1', 'b1>after']);
  assert.equal(n.L1.data.properties.condition, 'vars["anomalyDetectorZScoreNode_a1.executionStatus"] == "SUCCESS"');
  assert.equal(n.L2.data.properties.condition, 'vars["anomalyDetectorZScoreNode_b1.executionStatus"] == "SUCCESS"');
  for (const id of ['L1', 'L2']) {
    assert.equal(n[id].data.properties.maxIterations, 1);
    assert.equal(n[id].data.properties.onLimit, 'stop-with-warning');
  }
  // the two loop boxes do not overlap, and the node after them lies to the right of both
  assert.ok(n.L1.position.x + n.L1.width <= n.L2.position.x);
  assert.ok(n.L2.position.x + n.L2.width <= n.after.position.x);
});

test('the nothing-to-run scenarios run at maxIterations 10,000 and the failing ones are built as described', () => {
  const empty = byId(emptyLoops(base));
  assert.deepEqual(['E', 'EO', 'EI'].map((id) => empty[id].data.properties.maxIterations), [10000, 10000, 10000]);
  assert.equal(empty.EI.parentId, 'EO');
  const unconnected = unconnectedMemberLoop(base);
  assert.equal(byId(unconnected).L.data.properties.maxIterations, 10000);
  assert.ok(unconnected.edges.every((e) => e.target !== 'score'));
  assert.equal(byId(slowConditionLoop(base)).L.data.properties.condition, SLOW_CONDITION);
  assert.equal(byId(oneLongCallLoop(base)).L.data.properties.condition, ONE_LONG_CALL_CONDITION);
  const failing = failingNodeWithoutLoop(base);
  assert.ok(failing.nodes.every((n) => n.type !== 'Loop'));
  assert.equal(byId(failing).seed.data.properties.jsonArrayString, 'not a json array');
});

test('the one-long-call condition is one sets.intersects over doubled 10,000-element lists, within the text caps', () => {
  assert.equal(ONE_LONG_CALL_CONDITION, oneLongCallCondition(8, 7));
  assert.ok(ONE_LONG_CALL_CONDITION.length <= 2048);
  assert.deepEqual(conditionVariableNames(ONE_LONG_CALL_CONDITION), []);
  assert.equal((ONE_LONG_CALL_CONDITION.match(/sets\./g) || []).length, 1);
  assert.ok(ONE_LONG_CALL_CONDITION.indexOf('sets.intersects(a8, b7)') > 0);
  assert.ok(ONE_LONG_CALL_CONDITION.indexOf('lists.range(10000)') > 0 && ONE_LONG_CALL_CONDITION.indexOf('lists.range(9999) + [0]') > 0);
  let depth = 0;
  let deepest = 0;
  for (const ch of ONE_LONG_CALL_CONDITION) {
    if ('([{'.includes(ch)) deepest = Math.max(deepest, (depth += 1));
    if (')]}'.includes(ch)) depth -= 1;
  }
  assert.equal(depth, 0);
  assert.ok(deepest <= 32, `nesting ${deepest} is within the validator's 32 levels`);
  assert.equal(oneLongCallCondition(1, 0), 'cel.bind(r, lists.range(10000), cel.bind(q, lists.range(9999) + [0], cel.bind(a0, [r], cel.bind(a1, a0 + a0, cel.bind(b0, [q], sets.intersects(a1, b0))))))');
});

test('the shared-thread scenario: a thread-holding one-call loop and a cheap loop that always reaches its limit of 3', () => {
  assert.equal(THREAD_HOLDING_CONDITION, oneLongCallCondition(9, 9));
  assert.ok(THREAD_HOLDING_CONDITION.length <= 2048);
  assert.deepEqual(conditionVariableNames(THREAD_HOLDING_CONDITION), []);
  assert.equal(EVALUATION_THREADS, 4);
  const holder = byId(oneLongCallLoop(base, THREAD_HOLDING_CONDITION));
  assert.equal(holder.L.data.properties.condition, THREAD_HOLDING_CONDITION);
  assert.equal(holder.L.data.properties.onLimit, 'fail');
  const cheap = cheapLimitLoop(base);
  const n = byId(cheap);
  assert.equal(n.score.parentId, 'L');
  assert.equal(n.after.parentId, undefined);
  assert.deepEqual(n.L.data.properties, { ...n.L.data.properties, maxIterations: 3, onLimit: 'stop-with-warning' });
  assert.equal(n.L.data.properties.condition, 'vars["anomalyDetectorZScoreNode_score.executionStatus"] == "SUCCESS"');
  assert.deepEqual(cheap.edges.map((e) => `${e.source}>${e.target}`), ['seed>score', 'score>after']);
  assert.equal(byId(cheapLimitLoop(base, 200)).L.data.properties.maxIterations, 200);
});

test('the seed-variable loop reads a flow variable only seed sets, before the first iteration, and has the nodes and edges of the cheap loop', () => {
  const wf = seedVariableLoop(base);
  const n = byId(wf);
  const cheap = cheapLimitLoop(base, 1);
  assert.equal(n.L.type, 'Loop');
  assert.equal(n.score.parentId, 'L');
  assert.equal(n.after.parentId, undefined);
  assert.equal(n.L.data.properties.check, 'before');
  assert.equal(n.L.data.properties.maxIterations, 1);
  assert.equal(n.L.data.properties.onLimit, 'stop-with-warning');
  assert.equal(n.L.data.properties.condition, 'vars["createTableNode_seed.executionStatus"] == "SUCCESS"');
  assert.deepEqual(conditionVariableNames(n.L.data.properties.condition), ['createTableNode_seed.executionStatus']);
  // the same node ids, parents and edges as the cheap loop: a stored seed output of one is a valid cached output of the other
  assert.deepEqual(wf.nodes.map((node) => [node.id, node.parentId]), cheap.nodes.map((node) => [node.id, node.parentId]));
  assert.deepEqual(wf.edges.map((e) => `${e.source}>${e.target}`), cheap.edges.map((e) => `${e.source}>${e.target}`));
  assert.deepEqual(n.seed.data.properties, byId(cheap).seed.data.properties);
});

test('the self-starving run: one more check: before one-call loop than there are evaluation threads, all fed by seed', () => {
  const wf = selfStarvingLoops(base);
  const n = byId(wf);
  const loops = wf.nodes.filter((node) => node.id.startsWith('L'));
  assert.equal(loops.length, EVALUATION_THREADS + 1);
  for (const [i, loop] of loops.entries()) {
    assert.equal(loop.id, `L${i + 1}`);
    assert.equal(loop.data.properties.condition, ONE_LONG_CALL_CONDITION);
    assert.equal(loop.data.properties.check, 'before');
    assert.equal(n[`score${i + 1}`].parentId, loop.id);
  }
  assert.deepEqual(wf.edges.map((e) => `${e.source}>${e.target}`), ['seed>score1', 'seed>score2', 'seed>score3', 'seed>score4', 'seed>score5']);
  assert.equal(selfStarvingLoops(base, 2).nodes.length, 5);
});
