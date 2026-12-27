import { createDecipheriv } from 'node:crypto';
import { BaseUrlResolver, ResolvedMediaItem } from "../BaseResolver.js";

/**
 * Transfer.it (by MEGA) resolver.
 *
 * Protocol (reverse engineered, see https://github.com/feelmypain/transferit-cli/blob/main/API.md):
 *  - A link is https://transfer.it/t/<transfer handle>
 *  - Commands are JSON arrays POSTed to https://bt7.api.mega.co.nz/cs?id=<rand>&x=<handle>
 *    1. [{"a":"xi","xh":handle}]                          -> info (size, z = zip handle, zp = zip packing progress)
 *    2. [{"a":"f","c":1,"r":1}]                           -> {"f":[node, ...]} (with ?x=<handle> in url)
 *    3. [{"a":"g","n":node,"g":1,"pt":1,"ssl":1}]         -> {"g": storageUrl, "s": size} (with ?x=<handle>)
 *  - Node attributes "a" are "MEGA" + JSON, zero padded to a multiple of 16 and encrypted
 *    with AES-128-CBC and a zero IV. Key is the folder key, or bytes[0:16] XOR bytes[16:32] of a file key.
 *  - Password protected transfers answer -14 (not supported here).
 */
export class TransferItResolver extends BaseUrlResolver {
    private static API_HOST = 'https://bt7.api.mega.co.nz';

    constructor() {
        super({
            domains: [/https?:\/\/transfer\.it\/t\//],
            speedRank: 80
        });
    }

    private b64urlDecode(input: string): Buffer {
        const padded = input.replace(/-/g, '+').replace(/_/g, '/');
        return Buffer.from(padded, 'base64');
    }

    private decryptAttributes(key: Buffer, encoded: string): string {
        const data = this.b64urlDecode(encoded);
        const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16));
        decipher.setAutoPadding(false); // MEGA zero-pads attributes instead of PKCS7
        const plain = Buffer.concat([decipher.update(data), decipher.final()]);
        // strip the leading "MEGA" marker and trailing zero padding
        const text = plain.subarray(4).toString('utf8').replace(/\0.*$/s, '');
        return text;
    }

    private nodeName(node: TransferNode): string {
        try {
            let key: Buffer;
            if (node.t === 1) {
                key = this.b64urlDecode(node.k);
            } else {
                const fileKey = this.b64urlDecode(node.k);
                key = Buffer.alloc(16);
                for (let i = 0; i < 16; i++) key[i] = fileKey[i] ^ fileKey[i + 16];
            }
            const text = this.decryptAttributes(key, node.a);
            const parsed = JSON.parse(text) as { n?: string };
            if (parsed.n) return parsed.n;
        } catch {
            // fall through to handle based fallback
        }
        return node.h;
    }

    private async megaCommand<T>(handle: string, cmds: unknown[]): Promise<T> {
        const id = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
        const url = `${TransferItResolver.API_HOST}/cs?id=${id}&x=${handle}`;
        const res = await this.gotInstance.post(url, {
            json: cmds,
            headers: {
                'Origin': 'https://transfer.it',
                'Referer': `https://transfer.it/t/${handle}`
            },
            responseType: 'json'
        }).json<unknown>();
        const arr = Array.isArray(res) ? res : [res];
        const first = arr[0];
        // negative numbers are MEGA error codes
        if (typeof first === 'number') {
            if (first === -9) throw new Error(`Transfer not found or expired: ${handle}`);
            if (first === -14) throw new Error(`Transfer is password protected (unsupported): ${handle}`);
            if (first === -3 || first === -4 || first === -18) {
                // transient: retry once
                return this.megaCommand<T>(handle, cmds);
            }
            throw new Error(`MEGA API error ${first} for transfer ${handle}`);
        }
        return first as T;
    }

    async resolveInner(_urlToResolve: string): Promise<ResolvedMediaItem[]> {
        const handle = new URL(_urlToResolve).pathname.split('/').filter(Boolean).pop();
        if (!handle) throw new Error(`Could not extract transfer handle from ${_urlToResolve}`);

        const info = await this.megaCommand<TransferInfo>(handle, [{ a: 'xi', xh: handle }]);
        if (info && typeof info === 'object' && 'pw' in info && info.pw) {
            throw new Error(`Transfer is password protected (unsupported): ${handle}`);
        }

        const list = await this.megaCommand<{ f: TransferNode[] }>(handle, [{ a: 'f', c: 1, r: 1 }]);
        const nodes = list?.f ?? [];
        if (!nodes.length) return [];

        const nodesByHandle = new Map(nodes.map(n => [n.h, n]));
        const files = nodes.filter(n => n.t === 0);
        const rootFolder = nodes.find(n => !n.p);

        // Prefer the server packed zip when it is ready (single item for multi-file transfers,
        // and also fine for single file transfers).
        let targetNode: TransferNode | undefined;
        let targetTitle: string;
        let targetSize: number;

        const zipReady = info?.z && (info.zp === undefined || info.zp >= 65536);
        if (zipReady && info.z) {
            // zip node may not be in the list; its name is the transfer title-ish/root folder name
            targetNode = nodesByHandle.get(info.z) ?? ({ h: info.z, p: '', t: 0, a: '', k: '', s: info.size?.[0] } as TransferNode);
            targetTitle = rootFolder ? this.nodeName(rootFolder) : handle;
            targetSize = info.size?.[0] ?? targetNode.s ?? 0;
        } else if (files.length) {
            targetNode = files[0];
            targetTitle = this.nodeName(targetNode);
            targetSize = targetNode.s ?? 0;
        } else {
            return [];
        }

        const g = await this.megaCommand<{ g: string; s: number }>(handle, [
            { a: 'g', n: targetNode.h, g: 1, pt: 1, ssl: 1 }
        ]);
        if (!g?.g) return [];

        return [{
            isPlayable: true,
            title: targetTitle,
            link: g.g,
            size: g.s !== undefined ? String(g.s) : (targetSize ? String(targetSize) : undefined)
        } as ResolvedMediaItem];
    }
}

interface TransferInfo {
    size?: [number, number, number, number, number];
    z?: string;
    zp?: number;
    pw?: string;
    t?: string;
    m?: string;
}

interface TransferNode {
    h: string;
    p: string;
    t: number; // 0 file, 1 folder
    a: string;
    k: string;
    s?: number;
}
