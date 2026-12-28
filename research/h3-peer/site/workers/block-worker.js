import { B as BinaryFormat, p as proto, a as proto$1 } from './proposal.proto-CLdKwQBE.js';
import { e as encodeFrames, d as decodeFrames, B as BinaryWorker } from './binary-worker-xBvUELYv.js';

class ValidatorMessage extends BinaryFormat {
    get messageName() {
        return 'ValidatorMessage';
    }
    constructor(buffer) {
        if (buffer instanceof ValidatorMessage)
            return buffer;
        const name = 'validator-message';
        super(buffer, proto, { name });
    }
}

class BlockMessage extends BinaryFormat {
    get messageName() {
        return 'BlockMessage';
    }
    constructor(buffer) {
        if (buffer instanceof BlockMessage)
            return buffer;
        const name = 'block-message';
        super(buffer, proto$1, { name });
    }
    encode(decoded) {
        decoded = decoded || this.decoded;
        const validators = [];
        for (const validator of decoded.validators) {
            if (validator instanceof ValidatorMessage)
                validators.push(validator.encode());
            else
                validators.push(new ValidatorMessage(validator).encode());
        }
        return super.encode({
            ...decoded,
            validators: encodeFrames(validators)
        });
    }
    decode(encoded) {
        encoded = encoded || this.encoded;
        super.decode(encoded);
        // @ts-ignore
        // Binary-only protocol also requires canonical validator frame lengths.
        this.decoded.validators = decodeFrames(this.decoded.validators).map((validator) => new ValidatorMessage(validator).decoded);
        return this.decoded;
    }
}

const worker = new BinaryWorker();
globalThis.BigNumber = BigNumber;
globalThis.contracts = {};
const run = async (blocks) => {
    blocks = await Promise.all(blocks.map((block) => new BlockMessage(block)));
    blocks = blocks.sort((a, b) => a.decoded.timestamp - b.decoded.timestamp);
    blocks = await Promise.all(blocks.map((block) => new Promise(async (resolve, reject) => {
        // todo: tx worker or nah?
        await block.encode();
        const size = block.encoded.length || block.encoded.byteLength;
        const hash = await block.hash();
        const index = block.decoded.index;
        resolve({ ...block.decoded, hash, blockInfo: { hash, size, index } });
    })));
    return blocks;
};
const tasks = async (blocks) => {
    blocks = await run(blocks);
    worker.postMessage(blocks);
};
worker.onmessage((data) => tasks(data));
