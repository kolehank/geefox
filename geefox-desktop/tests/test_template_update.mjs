import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { publishTemplate } from "../template-github.mjs";
import { requestSubmission } from "../template-intake.mjs";
import { workflowFingerprint } from "../template-package.mjs";
import { gitTreeForFiles, ownedCatalog, prepareUpdate, readUpdateBase } from "../template-update.mjs";

const account = { login: "author-renamed", id: 21 };
const upstream = { id: 45, default_branch: "main" };
const repo = "/repos/kolehank/dscrawler-templates", fork = "/repos/" + account.login + "/dscrawler-templates";
const id = "template-d58cbe53-fd85-4aeb-9610-2e89aeeb7990";
const workflow = { id: "wf_legacy", version: "1.0", nodes: [{id:"start",type:"flow.start"}], edges: [] };
const old = { id, title: "Template", description: "Example", category: "other", author: "former-login", version: "1.3.8", icon: "icon.png" };
const files = { "manifest.json": Buffer.from(JSON.stringify(old)), "workflow.gflow.json": Buffer.from(JSON.stringify(workflow)),
  "README.md": Buffer.from("# Template\r\n\r\nExample\r\n\r\n1. Read the page.\r\n"), "icon.png": Buffer.from("png fixture") };
const hashBlob = (buf) => createHash("sha1").update("blob " + buf.length + "\0").update(buf).digest("hex");
const baseTree = gitTreeForFiles(files);
const target = { id, title: old.title, version: old.version, ownerId: account.id, baseTree, fingerprint: workflowFingerprint(workflow) };
async function base() {
  const tree = Object.entries(files).map(([path, bytes]) => ({path,mode:"100644",type:"blob",size:bytes.length,sha:hashBlob(bytes)}));
  return readUpdateBase(async (path) => {
    if (path === repo + "/git/trees/" + baseTree) return {sha:baseTree,tree};
    const file = tree.find((entry) => path.endsWith("/git/blobs/"+entry.sha));
    if (!file) assert.fail(path);
    return {size:file.size,encoding:"base64",content:files[file.path].toString("base64")};
  }, target);
}
function input(overrides = {}) {
  return { id: randomUUID(), title: old.title, description: old.description, category: old.category,
    usage: "1. Read the page.", workflow, update: {templateId:id,baseTree,cover:"keep"}, ...overrides };
}

test("catalog identifies the numeric owner and excludes missing or unverified legacy attribution", async () => {
  const result = await ownedCatalog([async (_url, options) => {
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers, undefined);
    return Response.json({schemaVersion:1, commit:"a".repeat(40), templates:[target, {...target, ownerId:22}, {...target, ownerId:undefined}]});
  }], account);
  assert.deepEqual(result, [target]);
});

test("metadata-only revisions preserve the original workflow bytes and cover, and enforce account and base", async () => {
  const baseline = await base();
  assert.equal(baseline.header.usage, "1. Read the page.");
  assert.equal(baseline.header.nextVersion, "1.3.9");
  assert.match(baseline.header.cover, /^data:image\/png;base64,/);
  assert.throws(() => prepareUpdate(input(), baseline, account), {code:"update_unchanged"});
  assert.throws(() => prepareUpdate(input({usage:"New"}), baseline, { ...account, id:22 }), {code:"update_forbidden"});
  assert.throws(() => prepareUpdate(input({update:{templateId:id,baseTree:"0".repeat(40),cover:"remove"}}), baseline, account), {code:"update_stale"});
  const updated = prepareUpdate(input({description:"New description",update:{templateId:id,baseTree,cover:"keep",keepWorkflow:true}}), baseline, account);
  assert.equal(updated.templateId,id);
  assert.equal(updated.fingerprint,target.fingerprint);
  assert.deepEqual(updated.files["workflow.gflow.json"],files["workflow.gflow.json"]);
  assert.deepEqual(updated.files["icon.png"],files["icon.png"]);
  assert.equal(JSON.parse(updated.files["manifest.json"]).author,account.login);
  assert.equal(JSON.parse(updated.files["manifest.json"]).version,"1.3.9");
  const withNewRule = prepareUpdate(input({workflow:{...workflow,nodes:[...workflow.nodes,{id:"end",type:"flow.end"}]},
    update:{templateId:id,baseTree,cover:"remove"}}),baseline,account);
  assert.equal(withNewRule.templateId,id);
  assert.notEqual(withNewRule.fingerprint,target.fingerprint);
  assert.equal(withNewRule.files["icon.png"],undefined);
  assert.equal(JSON.parse(withNewRule.files["manifest.json"]).icon,undefined);
  assert.deepEqual(withNewRule.files["README.md"],files["README.md"]);
});

test("metadata changes preserve published bytes and replacement workflows always remove local profile IDs", async () => {
  const original = { ...workflow, nodes: [{ id:"notify", type:"net.notify", config:{ profileId:"published", content:"message" } }] };
  const baseline = await base();
  baseline.header.workflow = original;
  baseline.fingerprint = workflowFingerprint(original);
  const bytes = Buffer.from(JSON.stringify(original, null, 4) + "\r\n");
  baseline.files["workflow.gflow.json"] = bytes;
  const replacement = { ...original, nodes:[{...original.nodes[0], config:{profileId:"local",content:"edited"}}] };
  const draft = input({workflow:replacement, description:"New description"});
  const kept = prepareUpdate({...draft,update:{...draft.update,keepWorkflow:true}}, baseline, account);
  assert.deepEqual(kept.bindings, []);
  assert.equal(kept.workflow, bytes.toString());
  assert.deepEqual(kept.files["workflow.gflow.json"], bytes);
  assert.equal(kept.fingerprint, baseline.fingerprint);
  for (const preserve of [false,true]) {
    const updated = prepareUpdate({...draft,preserveBindings:preserve?[{nodeId:"notify",key:"profileId"}]:[]}, baseline, account);
    const saved = JSON.parse(updated.files["workflow.gflow.json"].toString());
    assert.equal(saved.templateSetup, true);
    assert.deepEqual(saved.nodes[0].templateSetup, [{key:"profileId",kind:"profile"}]);
    assert.deepEqual(saved.nodes[0].config, {profileId:"", content:"edited"});
    assert.equal(updated.fingerprint, workflowFingerprint(saved));
  }
});

test("uploads a complete immutable update tree, reuses its intake issue after a retry, and rejects an obsolete base before writing", async () => {
  const makeDraft = async () => prepareUpdate(input({usage:"New notes",update:{templateId:id,baseTree,cover:"remove"}}),await base(), account);
  const draft = await makeDraft();
  const sourceTree = gitTreeForFiles(draft.files), parent="b".repeat(40), root="c".repeat(40), dirs="d".repeat(40), commit="e".repeat(40);
  let currentBase=baseTree, ref, issue, pushed=[], writes=0;
  const request=async (path,{method="GET",body}={})=>{
    if(method==="POST") writes++;
    if(path.startsWith(repo+"/pulls?")) return [];
    if(path.endsWith("/actions/workflows/template-submission.yml")) return {state:"active"};
    if(path===fork) return {fork:true,owner:account,parent:upstream,name:"dscrawler-templates",default_branch:"main"};
    if(path.startsWith(repo+"/issues?")) return issue?[issue]:[];
    if(path.endsWith("/branches/main")) return {commit:{sha:parent,commit:{tree:{sha:root}}}};
    if(path===repo+"/git/trees/"+root) return {tree:[{type:"tree",path:"templates",sha:dirs}]};
    if(path===repo+"/git/trees/"+dirs) return {tree:[{type:"tree",path:id,sha:currentBase}]};
    if(path===fork+"/git/ref/heads/dscrawler-update-source-"+sourceTree) return ref?{object:{sha:ref}}:null;
    if(path===fork+"/git/blobs" && method==="POST") return {sha:hashBlob(Buffer.from(body.content,"base64"))};
    if(path===fork+"/git/trees" && method==="POST") {
      if(!body.base_tree){pushed=body.tree;return {sha:sourceTree};}
      assert.deepEqual(body.tree,[{path:"templates/"+id,mode:"040000",type:"tree",sha:sourceTree}]);
      assert.equal(body.base_tree,root);return {sha:"f".repeat(40)};
    }
    if(path===fork+"/git/commits" && method==="POST"){assert.deepEqual(body.parents,[parent]);return {sha:commit};}
    if(path===fork+"/git/refs" && method==="POST"){assert.equal(body.ref,"refs/heads/dscrawler-update-source-"+sourceTree);ref=body.sha;return {};}
    if(path===repo+"/issues" && method==="POST"){assert.equal(body.title,"DsCrawler template update: "+id);issue={...body,number:8,user:account};return issue;}
    if(path.startsWith(repo+"/issues/8/comments"))return [];
    assert.fail(path);
  };
  const result=await publishTemplate(request,account,draft,"1",upstream);
  assert.equal(result.state,"queued");assert.equal(draft.issueNumber,8);
  assert.equal(JSON.parse(issue.body).sourceTree,sourceTree);
  assert.equal(JSON.parse(issue.body).baseTree,baseTree);
  assert.deepEqual(pushed.map(f=>f.path).sort(),["README.md","manifest.json","workflow.gflow.json"]);
  const writeCount=writes;
  assert.deepEqual(await requestSubmission(request,account,draft,draft.sourceFork,commit),{number:8,created:false});
  assert.equal((await publishTemplate(request,account,await makeDraft(),"1",upstream)).state,"queued");
  currentBase="9".repeat(40);
  await assert.rejects(publishTemplate(request,account,await makeDraft(),"1",upstream),{code:"update_stale"});
  assert.equal(writes,writeCount);
});

test("a closed unmerged revision can be resubmitted unchanged; retrying its original request stays idempotent", async () => {
  const draft = await prepareUpdate(input({usage:"Revise the notes"}),await base(),account);
  draft.sourceTree = gitTreeForFiles(draft.files);
  const commit = "b".repeat(40);
  const sourceFork = account.login + "/dscrawler-templates";
  let counter=0;
  const records=[];
  const request=async (path, {method,body}={})=>{
    if (path.startsWith(repo+"/issues?")) return records;
    assert.equal(path,repo+"/issues"); assert.equal(method,"POST");
    const item={...body,number:++counter,state:"closed",user:account};
    records.unshift(item);
    return item;
  };
  assert.equal((await requestSubmission(request,account,draft,sourceFork,commit)).number,1);
  assert.equal((await requestSubmission(request,account,draft,sourceFork,commit)).number,1);
  assert.equal((await requestSubmission(request,account,{...draft,id:randomUUID()},sourceFork,commit)).number,2);
});
