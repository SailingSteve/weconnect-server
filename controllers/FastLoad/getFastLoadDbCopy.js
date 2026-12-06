const { PrismaClient } = require('@prisma/client');
const util = require('util');
// const { unlink } = require('node:fs/promises');
const { allowableTables } = require('./allowableTables');
const exec = util.promisify(require('child_process').exec);
const { uniqueNamesGenerator, animals, names, colors,adjectives } = require('unique-names-generator');
const { doesPersonHaveIsAdmin } = require('../../models/personModel');
const { DateTime } = require('luxon');
const { Pool } = require('pg');         // DON'T COPY the use of pg, this is very specialized for fastload -- use prisma instead


// Primary database
const prisma = new PrismaClient();

// Secondary DB via native node-postgres driver
const secondaryDb = new Pool({
  connectionString: process.env.TEMP_COPY_DATABASE_URL,
});

// These global tables will be used, if we need to anonymize more than just the Person table, so
// that the anonymized data will be consistent in the other tables.
const globalSubstitutions = [];       // If we want to use these substitutions on the TeamMember table, this array might need to be persisted in a DB Table
const globalEmailSubstitutions = [];  // So we can replace emails consistently
const globalFirstNamesUsed = [];      // so we don't get duplicate (but randomly selected) emailPersonal primary keys

const getSubstitution = async (originalFirst, originalLast, originalPersonalEmail) => {
  if (globalSubstitutions.length) {
    const subEntry = globalSubstitutions.find((sub) => sub.originalPersonalEmail === originalPersonalEmail);
    if (subEntry) {
      return subEntry;
    }
  }
  const last = uniqueNamesGenerator({
    dictionaries: [colors, adjectives, animals],
    style: 'capital'
  }); // Red_Big_Donkey
  // const last =  uniqueNamesGenerator({ dictionaries: [animals]});
  const lastName  = last.charAt(0).toUpperCase() + last.slice(1); // Capitalize first letter and add the rest
  const newEntry = {
    originalFirst,
    originalLast,
    originalPersonalEmail,
    firstName: getUniqueFirstName(),
    lastName,
  };

  globalSubstitutions.push(newEntry);
  return newEntry;
};

/**
 * Returns the maximum id of table to be fetched from the MASTER server
 * Runs on the Master server
 * @param tableName
 * @returns {Promise<number|*>} the number of rows
 */
const getMaxId = async (tableName ) => {
  try {
    const queryStr = `SELECT MAX(id) FROM "${tableName}";`;
    // console.log('FastLoad: getMaxId query: ', queryStr);
    const result = await secondaryDb.query(queryStr);
    const { max } = result.rows[0];
    return max;
  } catch (error) {
    if (error?.code === '42703') { // column "id" does not exist for tables with @@unique composite id and no data
      console.log(`FastLoad: getMaxId for table ${tableName}, "id" does not exist for tables with @@unique composite id and no data`);
    } else {
      console.error('FastLoad: ', error);
    }
    return 0;
  }
};

const getUniqueFirstName = () => {
  let newFirstName = uniqueNamesGenerator({ dictionaries: [names]});
  while (globalFirstNamesUsed.includes(newFirstName)) {
    newFirstName += 'z';
  }
  globalFirstNamesUsed.push(newFirstName);
  return newFirstName;
};

const anonymizeTempTable = async ( tempDbName, tempTableName) => {
  const colNames = [];
  const firstNameFields = [];
  const lastNameFields = [];
  const emailFields = [];
  console.log('FastLoad: anonymizeTempTable tempTableName: ', tempTableName);

  const maxId = await getMaxId(tempTableName );

  try {
    const queryStr = `SELECT column_name
                   FROM ${tempDbName}.information_schema.columns 
                   WHERE table_name = '${tempTableName}'
                   ORDER BY ordinal_position;`;
    const colNamesObjs = await secondaryDb.query(queryStr);
    colNamesObjs?.rows?.forEach((obj) => {
      colNames.push(obj.column_name);
    });
    // console.log('FastLoad: getAnonymizedTable select column_name', colNames);
  } catch (error) {
    console.error('FastLoad: ', error);
  }

  colNames.forEach((colName) => {
    if (colName.toLowerCase().includes('name')) {
      if (colName.toLowerCase().includes('first')) {
        firstNameFields.push(colName);
      } else {
        lastNameFields.push(colName);
      }
    }
  });

  const excludedEmailFields = ['emailOfficialVerified', 'emailPersonalOkToShare', 'emailVerificationToken', 'emailVerified',
    'dateEmailCreated', 'statusEmailCreated'];
  colNames.forEach((colName) => {
    if (colName.toLowerCase().includes('email')) {
      if (!excludedEmailFields.includes(colName)) {
        emailFields.push(colName);
      }
    }
  });

  const junkDetectorTokens = ['deprecate', 'do-not-reply', 'donotreply', 'delete'];
  let skipCounter = 0;
  const emailRegex = /[-\s&#=_'+,<>()/]/gm;
  // Loop through the rows
  /* eslint-disable no-await-in-loop */
  for (let id = 1; id <= maxId; id++) {
    // find them in the live table
    let result = await secondaryDb.query(`SELECT * FROM public."${tempTableName}" where id = ${id}`);
    let person = result.rows[0]
    if (person) {
      const replacementPersonForJunkData = { ...person };
      let handlePersonWithJunkData = false;

      // Many "test" Person rows have non-unique fields that lead to primary key insertion errors after anonymizing them
      // So do a super simple temporary substitution for any rows that contain any of the junkDetectorTokens in names or email addresses
      // eslint-disable-next-line no-loop-func
      for (const token of junkDetectorTokens) {
        if (Object.hasOwn(person, "firstName") && (person.firstName || '').toLowerCase()
          .includes(token)) {
          replacementPersonForJunkData.firstName = `Junk${skipCounter++}`;
          handlePersonWithJunkData = true;
        }
        if (handlePersonWithJunkData || (Object.hasOwn(person, "lastName") && person.lastName || '').toLowerCase()
          .includes(token)) {
          replacementPersonForJunkData.lastName = 'JunkReplacementLastName';
          handlePersonWithJunkData = true;
        }

        emailFields.forEach((field) => {
          const fld = (person[field]);
          if (fld && typeof fld === 'string' && fld.toLowerCase().includes(token)) {
            handlePersonWithJunkData = true;
            const first = (replacementPersonForJunkData.firstName).replace(emailRegex, '');
            const last = (replacementPersonForJunkData.lastName).replace(emailRegex, '');
            replacementPersonForJunkData[field] = `${first}.${last}@nonsense.com`;
          }
        });

        if (handlePersonWithJunkData === true) {
          console.log(`FastLoad: replacing junky fields person: ${person.id}, first: ${person?.firstName}, last: ${person.lastName}, personal: ${person.emailPersonal} with: ${replacementPersonForJunkData.emailPersonal}`);
          person = replacementPersonForJunkData;
        }

        if (Object.hasOwn(person, "emailPersonal")) {  // This is the key field
          person.emailPersonal = `${id}@nonsense.com`;

          // console.log('FastLoad: anonymizeTempTable', person);
          let sql = `UPDATE public."${tempTableName}" SET `;
          const personFirst = (person.firstName).length ? person.firstName : (person.id).toString();
          const personLast = (person.lastName).length ? person.lastName : (person.id).toString();
          const { firstName: newFirstName, lastName: newLastName } = await getSubstitution(personFirst, personLast, person.emailPersonal);

          firstNameFields.forEach((field) => {
            sql = `${sql} "${field}" = '${newFirstName}', `;
          });

          // eslint-disable-next-line no-loop-func
          lastNameFields.forEach((field) => {
            sql = `${sql}"${field}" = '${newLastName}', `;
          });

          // linkedinUrl
          if (person.linkedInUrl && person.linkedInUrl.length) {
            const anon = `https://www.linkedin.com/in/${newFirstName}-${newLastName}`.toLowerCase();
            sql = `${sql}"linkedInUrl" = '${anon}', `;
          }

          // eslint-disable-next-line no-loop-func
          emailFields.forEach((field) => {
            let newEmail = '';
            if (person[field]) {
              if (globalEmailSubstitutions[person[field]]) {
                newEmail = globalEmailSubstitutions[person[field]];
              } else {
                const email = person[field];
                const index = email.indexOf('@');
                if (index < 2) {
                  // console.log(`FastLoad: email problem for ${field} with value ${email}, skipping field`);
                }
                newEmail = `${newFirstName}.${newLastName}${email.substring(index)})`;
                newEmail = newEmail.replace(')', '').toLowerCase();
                globalEmailSubstitutions[person[field]] = newEmail;
              }
              sql = `${sql}"${field}" = '${newEmail}', `;
            }
          });

          sql = sql.slice(0, -2);
          sql = sql.replace('\n', '');
          sql += `, "phoneNumber" = '14155551212', "birthdayMonthAndDay" = 'April 1' WHERE id = '${id}';`;

          try {
            await secondaryDb.query(`SELECT table_name FROM  ${tempDbName}.information_schema.tables where table_name = 'Person_temp'`);
            // console.log('FastLoad: Check for Person_temp: ', resp);
          } catch (error) {
            console.error('FastLoad: Check for Person_temp error', JSON.stringify(error));
          }

          // console.log(sql);
          try {
            await secondaryDb.query(sql);
            // console.log('FastLoad: Row UPDATE successful', sql);
          } catch (error) {
            console.error('FastLoad: Row UPDATE error', JSON.stringify(error), sql);    // add sql
          }
        }
      }
    }
  }
  // console.log(JSON.stringify(globalSubstitutions));
  return true;
};

const dumpTheMainDB = async (plainDumpFileName) => {
  const dbContainerName = process.env.DATABASE_CONTAINER ?? 'weconnect-server-weconnect-db-1';

  // Dump the main db to a sql tmp file as the new temp db name
  // PGPASSWORD="admin" pg_dump -h weconnect-server-weconnect-db-1 -p 5432 -U postgres -d temp_copy_wevoteserverdb > /tmp/backup4.sql
  const dumpCmd = `PGPASSWORD="${process.env.DATABASE_PASSWORD}" \
      pg_dump -h ${dbContainerName} -p ${process.env.DATABASE_PORT} -U ${process.env.DATABASE_USER} -d ${process.env.DATABASE_NAME} > ${plainDumpFileName}`;
  console.log(`FastLoad: about to exec this dump db command: '${dumpCmd}'`);
  const { stdout: stdout1 } = await exec(dumpCmd);
  console.log(`FastLoad: results of exec dump command:  ${stdout1}`);
}

// Make a temp copy of the main db, by dumping the main db to file
const createTempCopyDb = async (dbName, tempDbName, plainDumpFileName) => {
  try {
    // const tempFile = `${process.env.PATH_FOR_TEMP_FILES}/dump${Date.now()}.sql`;
    const dbContainerName = process.env.DATABASE_CONTAINER ?? 'weconnect-server-weconnect-db-1';
    console.log(`FastLoad: copying db '${dbName}' to db '${tempDbName}' via temp file ${plainDumpFileName}`);

    // Dump the main db to a sql tmp file as the new temp db name
    await dumpTheMainDB(plainDumpFileName);

    // Create the new tempDb in Postgres
    // PGPASSWORD="admin" psql -U postgres -h weconnect-server-weconnect-db-1 -c "CREATE DATABASE temp_copy_wevoteserverdb3"
    const createCmd = `PGPASSWORD="${process.env.DATABASE_PASSWORD}" \
      psql -p ${process.env.DATABASE_PORT} -U ${process.env.DATABASE_USER} -h ${dbContainerName} -c "CREATE DATABASE ${tempDbName}"`;
    console.log(`FastLoad: about to exec this create db command: '${createCmd}'`);
    const { stdout: stdout2 } = await exec(createCmd);
    console.log(`FastLoad: results of exec create command:  ${stdout2}`);

    // Populate new tempDb with contents from main db, which has been stored in the plainDumpFileName file
    // cat backup3.sql | PGPASSWORD="admin" psql -U postgres -h weconnect-server-weconnect-db-1 temp_copy_wevoteserverdb3
    const populateCmd = `cat ${plainDumpFileName} | PGPASSWORD="${process.env.DATABASE_PASSWORD}" \
      psql -p ${process.env.DATABASE_PORT} -U ${process.env.DATABASE_USER} -h ${dbContainerName} ${tempDbName}`;
    console.log(`FastLoad: about to exec this populate db command: '${populateCmd}'`);
    const { stdout: stdout3 } = await exec(populateCmd);
    // console.log(`FastLoad: results of exec populate command:  ${stdout3}`);
  } catch (error) {
    console.log(`FastLoad: Exec to make a temp copy of the db threw: ${error}`);
  }
}

const dumpTheTempCopyDb = async (anonymizedDumpFileName) => {
  try {
    const dbContainerName = process.env.DATABASE_CONTAINER ?? 'weconnect-server-weconnect-db-1';
    console.log(`FastLoad: dumping anonymized db '${process.env.TEMP_COPY_DATABASE_NAME}' via temp file ${anonymizedDumpFileName}`);

    // Dump the secondary db to a sql tmp file as the new temp db name
    // PGPASSWORD="admin" pg_dump -h weconnect-server-weconnect-db-1 -p 5432 -U postgres -d temp_copy_wevoteserverdb > /tmp/backup4.sql
    const dumpCmd = `PGPASSWORD="${process.env.DATABASE_PASSWORD}" \
      pg_dump -h ${dbContainerName} -p ${process.env.DATABASE_PORT} -U ${process.env.DATABASE_USER} -d ${process.env.TEMP_COPY_DATABASE_NAME} > ${anonymizedDumpFileName}`;
    console.log(`FastLoad: about to exec this dump (for the temp db) command: '${dumpCmd}'`);
    const { stdout: stdout1 } = await exec(dumpCmd);
    console.log(`FastLoad: results of exec dump command:  ${stdout1}`);
  } catch (error) {
      console.log(`FastLoad: failed to pg_dump (for the temp db): '${error}'`)
  }
}

// const deleteTempCopyDbTextFile = async (tempDbFile) => {
//   try {
//     console.log(`FastLoad: about to delete the exported TempCopyDbFile: '${tempDbFile}'`);
//     await unlink(tempDbFile);
//     console.log('FastLoad: File deleted successfully');
//   } catch (error) {
//     console.error('Error deleting file:', error.message);
//   }
// }

async function dropTempDatabase(tempDbName) {
  // await secondaryDb.end();   // Close secondary db connection
  if (tempDbName.includes('temp_copy')) {
    const queryStr = `DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE);`;
    console.log(`FastLoad: dropTempDatabase query: ${queryStr}`);
    const results =  await prisma.$queryRawUnsafe(queryStr);
    console.log(`FastLoad: dropTempDatabase ${tempDbName} results:  ${results}`);
  } else {
    console.error('ABORT -- Attempted to drop database that might not be temporary:', tempDbName);
  }
}

const anonymizeTempCopyDb = async (tempDbName) => {
  let i = 0;
  for (; i < allowableTables.length; i++) {
    const tempTableName = allowableTables[i];
    console.log(`FastLoad: anonymizing temporary copy of table ${tempTableName}`);
    await anonymizeTempTable(tempDbName, tempTableName );
  }
  console.log(`FastLoad: anonymized  ${i} tables`);
}

/**
 * Entry point from the API  /apis/v1/fast-load-db-copy-retrieve
 * @param req
 * @param res
 * @returns {Promise<*|null>}
 */
exports.getFastLoadDbCopy = async (req, res) => {
  const t0 = Date.now();
  console.log('`FastLoad: getFastLoadDbCopy: Entry in 0 ms');
  // This function gets the database's content, possibly anonymizes it, and sends it to the client, so it HAS TO be able to be run on the production server
  const isOnSourceOfTruthServer = (process.env.SERVER_IS_SOURCE_OF_TRUTH === true) || (process.env.SERVER_IS_SOURCE_OF_TRUTH === 'true');
  const { host }  = req;
  const isOnWeVoteMasterURL = host.toLowerCase().includes('wevote.org') || host.toLowerCase().includes('wevote.us');
  if (!isOnWeVoteMasterURL && !isOnSourceOfTruthServer) {
    console.log('getFastLoadDbCopy: Detected that we are on client side since weconnect-server environment variable SERVER_IS_SOURCE_OF_TRUTH is false, so returning null');
    return null;
  }

  const dbName = process.env.DATABASE_NAME;
  const tempDbName = process.env.TEMP_COPY_DATABASE_NAME;
  const dateString = DateTime.now()
    .toISO()
    .slice(0, -10)
    .replace(':', '-');
  const plainDumpFileName = `${process.env.PATH_FOR_TEMP_FILES}/WeConnectFullDbPlainDump-${dateString}.sql`
  const anonymizedDumpFileName = `${process.env.PATH_FOR_TEMP_FILES}/WeConnectFullDbAnonymousDump-${dateString}.sql`
  console.log('FastLoad:  getFastLoadDbCopy db dump text file paths: ', plainDumpFileName, anonymizedDumpFileName);

  // dump the unaltered main db into a text file containing SQL that we can recreate the DB, this might be the return payload if we do not need to anonymize the data
  await dumpTheMainDB(plainDumpFileName);

  const { email = '', password = '' } = req.body;
  const isAdmin = await doesPersonHaveIsAdmin(email, password)
  const anonymizeSensitiveData = email.length ? false : isAdmin;

  console.log(`FastLoad: getFastLoadDbCopy email: '${email}', personIsAdmin: ${isAdmin}, anonymize: ${anonymizeSensitiveData}`);

  if (anonymizeSensitiveData) {
    // Anonymize if we received valid admin credentials
    // Start by making a new 100% copy of the main db
    await createTempCopyDb(dbName, tempDbName, plainDumpFileName);
    console.log(`FastLoad: created createTempCopyDb in ${((new Date()) - t0).toLocaleString('en-US')} ms`);

    // Anonymize the temporary copy of the main db
    await anonymizeTempCopyDb(tempDbName);
    console.log(`FastLoad: anonymized anonymizeTempCopyDb at ${((new Date()) - t0).toLocaleString('en-US')} ms`);

    // Now that we have anonymized the temp db, dump it to a text file that can be sent to the developer's local weconnect-server
    await dumpTheTempCopyDb(anonymizedDumpFileName);

    // Now that we have dumped the temp db, we no longer need the temp db dump file, so delete it
    // await deleteTempCopyDb(tempDbName)

    // Now that we have dumped the temp db, we no longer need the temp db that we just copied within Postgres, so drop it
    try {
      await dropTempDatabase(tempDbName);
      console.log(`FastLoad: dropped dropTempDatabase at ${((new Date()) - t0).toLocaleString('en-US')} ms`);
    } catch (err) {
      console.log('FastLoad: Error while dropping temp database: ', err);
    }
  }

  // Return anonymized data if the api provides a valid admin login, otherwise return the original dump of the main db
  const returnFileName = anonymizeSensitiveData ? anonymizedDumpFileName : plainDumpFileName;

  // Use express to sendFile to the developer's local weconnect-server
  console.log(`FastLoad: Completed res.sendFile at ${((new Date()) - t0).toLocaleString('en-US')} ms`);
  // handles large multipart sends
  return res.sendFile(returnFileName, async (err) => {
    console.log('FastLoad: Error in getFastLoadDbCopy: ', err);
  });
}
