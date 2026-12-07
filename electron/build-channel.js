'use strict'

const { buildDrive } = require('./channels')

const standard = ['dev', 'provision', 'production']
const reserved = new Set(['other', 'candidate', 'prototype', ...Object.getOwnPropertyNames(Object.prototype)].map(name => name.toLowerCase()))
const channelName = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) && !reserved.has(value.toLowerCase()) ? value : null

function resolveBuildChannel(evidence, configured, confirmation, workflowChannel) {
  const drive = buildDrive(evidence?.link)
  const recorded = channelName(evidence?.channel)
  const hint = recorded || channelName(workflowChannel)
  const available = new Set([...standard, ...Object.keys(configured).filter(channelName)])
  if (hint) available.add(hint)
  let choice = null
  if (confirmation === 'other') choice = confirmation
  else if (channelName(confirmation)) {
    choice = [...available].find(name => name.toLowerCase() === confirmation.toLowerCase()) || confirmation
    available.add(choice)
  }
  const matches = [...available].filter(name => drive && buildDrive(configured[name]) === drive)
  const blocked = [...available].filter(name => drive && buildDrive(configured[name]) && !matches.includes(name))
  const choices = [...available].filter(name => !blocked.includes(name)).concat('other')
  const suggested = matches.length === 1 ? matches[0] : choices.includes(hint) ? hint : null
  const result = { name: null, drive, link: drive ? evidence.link : null, source: null, choices, blocked, suggested,
    unresolvedPackage: evidence?.unresolvedPackage === true }
  if (drive && evidence?.complete) {
    const detected = matches.length === 1 ? matches[0] : recorded
    if (choices.includes(detected) && (!matches.length || matches.includes(detected))) {
      return { ...result, name: detected, source: 'artifact' }
    }
  }
  return choices.includes(choice) ? { ...result, name: choice, source: 'manual' } : result
}

function requireBuildChannel(channel) {
  if (!channel.name) throw new Error('Confirm which update channel this build was made for before staging.')
  return channel
}

module.exports = { channelName, resolveBuildChannel, requireBuildChannel }
