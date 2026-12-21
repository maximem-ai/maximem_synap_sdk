function contextText(items) {
    if (!Array.isArray(items)) return '';
    return items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item && item.content !== undefined && item.content !== null && String(item.content).trim() !== '')
        .sort((x, y) => {
            const rx = typeof x.item.rank === 'number' ? x.item.rank : Infinity;
            const ry = typeof y.item.rank === 'number' ? y.item.rank : Infinity;
            return rx === ry ? x.index - y.index : rx - ry;
        })
        .map(({ item }) => '- ' + String(item.content).replace(/\s*\r?\n\s*/g, ' ').trim())
        .join('\n');
}
