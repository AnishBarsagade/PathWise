const dbService = require('../src/services/dbService');

afterAll(() => {
  dbService.closeDb();
});
