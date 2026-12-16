/*
Author: Ing. Luca Gian Scaringella
GitHub: LucaCode
Copyright(c) Ing. Luca Gian Scaringella
 */

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(condition, timeout = 3000, message = 'Condition not reached in time.') {
    const start = Date.now();
    while(!condition()) {
        if(Date.now() - start > timeout) throw new Error(message);
        await sleep(5);
    }
}

module.exports = {sleep, waitUntil};
