// matrix-skip.js — skip matrix work for objects that did not change and for hidden subtrees.
//
// Problem: every render three.js walks the WHOLE scene graph (hidden regions included) in
// Object3D.updateMatrixWorld(), rebuilds each matrixAutoUpdate object's local matrix from position /
// quaternion / scale, and multiplies the world matrix. For an object that did not move both steps
// give the same result again. In the original project's phone profiles this was a noticeable share of the frame;
// examples/bench-matrix-skip.html measures the saving on a synthetic scene (about 2x when nothing is hidden, far more
// when most regions are hidden).
//
// What this does (the result is identical; examples/matrix-skip-test.html checks it with randomized operations, and it
// was also compared pixel-for-pixel in the original project):
//   1) the local matrix is rebuilt only when position / quaternion / scale / parent actually changed;
//   2) the world matrix is multiplied only when the local matrix changed or the parent moved (three's own rule);
//   3) HIDDEN subtrees are skipped after one full computation. Only the subtree ROOT keeps fresh matrices
//      (distance / collision code may read the root's matrixWorld). If the root or an ancestor moved, the
//      subtree is flagged and fully recomputed the first time it is visited while visible again.
//   4) A subtree that contains audio (PositionalAudio writes its panner position in updateMatrixWorld) or
//      bones is NEVER skipped: a visible SkinnedMesh is drawn with the bones' world matrices even when the
//      branch holding the bone is hidden (found by pixel comparison: a weapon attached to a hidden mount
//      was drawn in a stale pose).
//
// Explicit calls to `updateMatrix()` are not touched. Objects with `pivot !== null` always take the full path.
//
// Caveats — read these:
//   * It monkey-patches Object3D.prototype.updateMatrixWorld / add / remove and Skeleton.prototype.init.
//   * Code that reads `matrixWorld` of a hidden object (other than the subtree root) gets a stale value
//     until the object becomes visible again.
//   * Code that edits `object.matrix` by hand while matrixAutoUpdate is true is overwritten only when the
//     position/quaternion/scale changed (same as three does when you set them), so prefer setting P/Q/S.
//
// Usage:
//   import { installMatrixSkip } from './matrix-skip.js';
//   const ms = installMatrixSkip({ skipHidden: true });
//   ms.markStatic(someHiddenRegionRoot);   // optional: also skip when it is hidden BEFORE its first full pass
//   ms.uninstall();                        // restores the original methods
import * as THREE from 'three';

let installed = null;

export function installMatrixSkip({ skipHidden = true } = {}) {
    if (installed) return installed;
    const O = THREE.Object3D.prototype;
    const orig = { update: O.updateMatrixWorld, add: O.add, remove: O.remove, skeletonInit: THREE.Skeleton.prototype.init };

    // Refresh only the hidden node's OWN matrices (without descending into children).
    // Returns whether the root changed, or null = "take the full path".
    const refreshRoot = (c, force) => {
        if (c.pivot !== null) return null;
        if (c.matrixAutoUpdate && (c._trs === undefined || c._trsParent !== c.parent)) return null;   // first time / re-parented
        let changed = false;
        if (c.matrixAutoUpdate) {
            const p = c.position, q = c.quaternion, sc = c.scale, k = c._trs;
            if (k[0] !== p.x || k[1] !== p.y || k[2] !== p.z || k[3] !== q._x || k[4] !== q._y || k[5] !== q._z || k[6] !== q._w ||
                k[7] !== sc.x || k[8] !== sc.y || k[9] !== sc.z) {
                c.updateMatrix();
                k[0] = p.x; k[1] = p.y; k[2] = p.z; k[3] = q._x; k[4] = q._y; k[5] = q._z; k[6] = q._w; k[7] = sc.x; k[8] = sc.y; k[9] = sc.z;
                changed = true;   // updateMatrix also sets matrixWorldNeedsUpdate
            }
        }
        if (c.matrixWorldNeedsUpdate || force) {
            if (c.matrixWorldAutoUpdate === true) c.matrixWorld.multiplyMatrices(c.parent.matrixWorld, c.matrix);
            c.matrixWorldNeedsUpdate = false; changed = true;
        }
        return changed;
    };

    O.updateMatrixWorld = function (force) {
        if (this.matrixAutoUpdate) {
            const p = this.position, q = this.quaternion, s = this.scale;
            let k = this._trs;
            if (k === undefined || this.pivot !== null || this._trsParent !== this.parent ||
                k[0] !== p.x || k[1] !== p.y || k[2] !== p.z ||
                k[3] !== q._x || k[4] !== q._y || k[5] !== q._z || k[6] !== q._w ||
                k[7] !== s.x || k[8] !== s.y || k[9] !== s.z) {
                this.updateMatrix();
                if (k === undefined) k = this._trs = new Float64Array(10);
                k[0] = p.x; k[1] = p.y; k[2] = p.z;
                k[3] = q._x; k[4] = q._y; k[5] = q._z; k[6] = q._w;
                k[7] = s.x; k[8] = s.y; k[9] = s.z;
                this._trsParent = this.parent;
            }
        }
        if (this.matrixWorldNeedsUpdate || force) {
            if (this.matrixWorldAutoUpdate === true) {
                if (this.parent === null) this.matrixWorld.copy(this.matrix);
                else this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
            }
            this.matrixWorldNeedsUpdate = false;
            force = true;
        }
        const children = this.children;
        for (let i = 0, l = children.length; i < l; i++) {
            const c = children[i];
            // Registered static hidden subtree (markStatic): skip. If the parent moved this frame (force), flag the node
            // so its world matrix is rebuilt the first time it is visited while visible.
            if (c._skipStatic === 1 && c.visible === false) {
                if (force) c.matrixWorldNeedsUpdate = true;
                continue;
            }
            // Any hidden subtree that has been fully computed once and holds no audio/bones.
            if (skipHidden && c.visible === false && c._computed === 1 && c._keep !== 1) {
                const r = refreshRoot(c, force);
                if (r !== null) { if (r) c._pending = 1; continue; }
            }
            if (c._pending === 1) { c._pending = 0; c.updateMatrixWorld(true); } else c.updateMatrixWorld(force);
        }
        if (this._skipStatic === 0) this._skipStatic = 1;   // the whole subtree has been computed at least once
        this._computed = 1;
    };

    // Skeleton bones are not always THREE.Bone (some rigs use plain Groups): mark them and all their ancestors as "keep".
    THREE.Skeleton.prototype.init = function () {
        const r = orig.skeletonInit.apply(this, arguments);
        for (const b of this.bones) { if (!b) continue; b._isBone = 1; for (let q = b; q; q = q.parent) q._keep = 1; }
        return r;
    };
    // A subtree added under a skippable node must be walked once more so the new objects get world matrices.
    // Audio/bone nodes in the added subtree mark ALL ancestors inside it (hidden intermediate nodes included).
    const hasKeep = (n) => {
        let v = false;
        n.traverse((o) => {
            if (!(o.isAudio || o.isBone || o._isBone === 1 || o.type === 'Audio' || o.type === 'PositionalAudio')) return;
            v = true;
            for (let q = o; q && q !== n.parent; q = q.parent) q._keep = 1;
        });
        return v;
    };
    O.add = function (...objects) {
        let keep = false;
        for (let i = 0; i < objects.length; i++) {
            const n = objects[i]; if (!n || !n.isObject3D) continue;
            n._computed = 0;   // new parent: one full pass
            if (hasKeep(n)) { keep = true; n._keep = 1; }
        }
        for (let p = this; p !== null && p !== undefined; p = p.parent) { if (p._skipStatic === 1) p._skipStatic = 0; p._computed = 0; if (keep) p._keep = 1; }
        return orig.add.apply(this, objects);
    };
    // A removed object drops its cache: if its parent moves meanwhile and the object is re-added to the SAME parent,
    // its world matrix must not stay stale (add() removes from the old parent through remove(); clear() calls remove()).
    O.remove = function (...objects) {
        for (let i = 0; i < objects.length; i++) { const n = objects[i]; if (n && n._trs !== undefined) n._trs = undefined; }
        return orig.remove.apply(this, objects);
    };

    installed = {
        /** Register a (usually large, static, often hidden) subtree root: it is skipped while hidden even before its first full pass. */
        markStatic(object) { if (object && object._skipStatic === undefined) object._skipStatic = 0; return object; },
        uninstall() {
            O.updateMatrixWorld = orig.update; O.add = orig.add; O.remove = orig.remove; THREE.Skeleton.prototype.init = orig.skeletonInit;
            installed = null;
        },
    };
    return installed;
}
