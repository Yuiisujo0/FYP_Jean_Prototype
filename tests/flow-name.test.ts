import test from 'node:test';
import assert from 'node:assert/strict';
import { nameFromRequest } from '../src/lib/flowName.ts';

test('a short request is kept as the name', () => {
  assert.equal(nameFromRequest('Items under 5 in stock at Kuching HQ'), 'Items under 5 in stock at Kuching HQ');
});

test('polite openings and "show me" are dropped', () => {
  assert.equal(nameFromRequest('Please show me the employees in Sales'), 'Employees in Sales');
  assert.equal(nameFromRequest('Can you list all the orders still pending?'), 'Orders still pending');
  assert.equal(nameFromRequest('give me a list of suppliers in Kuching'), 'Suppliers in Kuching');
});

test('a long request is cut at a whole word, with no dangling small word and no "…"', () => {
  const name = nameFromRequest('Show me employees in the Sales department who joined after 2020 sorted by salary');
  assert.equal(name, 'Employees in the Sales department who joined');
  assert.ok(name.length <= 48);
  assert.doesNotMatch(name, /…|\s$/);
});

test('a name that is already taken gets a number', () => {
  assert.equal(nameFromRequest('Low stock', ['Low stock']), 'Low stock (2)');
  assert.equal(nameFromRequest('Low stock', ['low stock', 'Low stock (2)']), 'Low stock (3)');
});

test('a request of only filler words keeps its words, and an empty one is untitled', () => {
  assert.equal(nameFromRequest('show me'), 'Show me');
  assert.equal(nameFromRequest('   '), 'Untitled workflow');
});
