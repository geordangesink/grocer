const { crc32 } = require('node:zlib')

function zip(entries) {
  const files = [], index = []
  let offset = 0
  for (const [filename, value, mode = 0o100644] of entries) {
    const name = Buffer.from(filename), data = Buffer.from(value)
    const header = Buffer.alloc(30), central = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x0314, 4)
    header.copy(central, 6, 4, 30)
    central.writeUInt32LE(mode * 0x10000, 38)
    central.writeUInt32LE(offset, 42)
    index.push(central, name)
    files.push(header, name, data)
    offset += header.length + name.length + data.length
  }
  const directory = Buffer.concat(index), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...files, directory, end])
}

module.exports = { zip }
